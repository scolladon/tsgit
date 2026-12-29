/**
 * Cross-tool revert interop. Pins tsgit's `repo.revert` against real `git revert`:
 *   - clean single revert: resulting tree + the `Revert "…"` message (which embeds
 *     the reverted commit's oid) + single parent parity;
 *   - bidirectional sequencer resume — a tsgit-started multi-revert finished by
 *     `git revert --continue`, and a git-started multi-revert finished by
 *     `repo.revert.continue` — the proof of a git-byte-faithful, cross-tool-
 *     resumable `.git/sequencer/` (`revert <oid> <subject>` todo);
 *   - merge-commit co-refusal (both tools reject a no-mainline merge revert).
 *
 * The revert commit's own author/committer carry a live timestamp on the tsgit
 * side, so equivalence is asserted via the host-independent tree readback
 * (`git write-tree`), the message (whose embedded oid is deterministic because
 * the reverted history is pinned), and the parent count — not the revert commit's
 * raw oid. Signing is disabled on both sides.
 *
 * @writes
 *   surface: revert
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 *
 * @proves
 *   surface:        revert, revert.continue
 *   bucket:         cross-tool-interop
 *   unique:         the revert todo verb and the Revert message embedding the reverted oid survive a handover between the two tools
 *   interopSurface: sequencer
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
import { cp, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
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
  DELETED,
  EDITED,
  entryIn,
  IDENTITY_CONFIG,
  MARKING_DRIVER,
  modeOnlySides,
  onDisk,
  POSIX,
  stagesOf,
  TEXTS,
  type TwinRuns,
  twinState,
  withRest,
} from './merge-twin-fixtures.js';
import {
  buildNoCommitSeed,
  copyTwins,
  makeScratchRoot,
  noCommitState,
  runGitStep,
  runGitSteps,
  withFixedClock,
} from './no-commit-state-fixtures.js';
import { trackedRepositories } from './repository-lifecycle.js';

const AUTHOR = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;

/** Fixed author + committer date so the reverted history (hence its oids) is identical across tools. */
const FIXED_DATE = '1700000000 +0000';

const configGit = (dir: string): void => {
  git(dir, 'config', 'user.name', 'Ada');
  git(dir, 'config', 'user.email', 'ada@example.com');
};

const writeWork = (dir: string, rel: string, content: string): void => {
  writeFileSync(path.join(dir, rel), content);
};

/** `git commit` with a pinned author + committer identity and date (deterministic oid). */
const gitCommit = (dir: string, message: string): void => {
  runGit(['-C', dir, 'commit', '-q', '-m', message, '--author', 'Ada <ada@example.com>'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
};

/** The revert commit's message + parent count (committer omitted: live timestamp). */
const commitShape = (dir: string): { message: string; parents: number } => {
  const raw = git(dir, 'cat-file', 'commit', 'HEAD');
  const lines = raw.split('\n');
  const parents = lines.filter((l) => l.startsWith('parent ')).length;
  const blank = lines.indexOf('');
  const message = lines.slice(blank + 1).join('\n');
  return { message, parents };
};

/** Whether a `.git/<file>` in-progress marker is present. */
const hasState = (dir: string, file: string): boolean => existsSync(path.join(dir, '.git', file));

describe.skipIf(!GIT_AVAILABLE)('revert interop', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('revert');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  describe('Given the tip commit reverted on main, When repo.revert.run reverts it', () => {
    it('Then tsgit matches git: resulting tree, Revert message, single parent', async () => {
      // Arrange — identical pinned history in both repos.
      runGit(['init', '-q', '-b', 'main', pair.peer]);
      configGit(pair.peer);
      writeWork(pair.peer, 'f.txt', 'v1\n');
      git(pair.peer, 'add', 'f.txt');
      gitCommit(pair.peer, 'base');
      writeWork(pair.peer, 'f.txt', 'v2\n');
      git(pair.peer, 'add', 'f.txt');
      gitCommit(pair.peer, 'change f');
      runGit(['-C', pair.peer, '-c', 'core.editor=true', 'revert', '--no-edit', 'HEAD']);

      const repo = await openRepository({ cwd: pair.ours });
      await repo.init();
      configGit(pair.ours);
      await writeFile(path.join(pair.ours, 'f.txt'), 'v1\n');
      await repo.add(['f.txt']);
      await repo.commit({ message: 'base', author: AUTHOR, committer: AUTHOR });
      await writeFile(path.join(pair.ours, 'f.txt'), 'v2\n');
      await repo.add(['f.txt']);
      await repo.commit({ message: 'change f', author: AUTHOR, committer: AUTHOR });

      // Act
      const result = await repo.revert.run({ commits: ['HEAD'] });

      // Assert
      expect(result.kind).toBe('reverted');
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
      const ours = commitShape(pair.ours);
      const peer = commitShape(pair.peer);
      expect(ours.message).toBe(peer.message); // `Revert "change f"\n\nThis reverts commit <same oid>.`
      expect(ours.message.startsWith('Revert "change f"')).toBe(true);
      expect(ours.parents).toBe(1);
      expect(peer.parents).toBe(1);
      await repo.dispose();
    });
  });

  describe('Given a tsgit-started multi-revert conflict, When git revert --continue runs', () => {
    it('Then git revert --continue finishes it (tsgit sequencer is git-readable)', async () => {
      // Arrange — git builds the history; tsgit starts the multi-revert and stops.
      const dir = pair.ours;
      const { c2, c3 } = buildRevertConflictRange(dir);
      const repo = await openRepository({ cwd: dir });
      const stop = await repo.revert.run({ commits: [c3, c2] });
      expect(stop.kind).toBe('conflict');
      await repo.dispose();

      // Resolve, then hand the sequencer off to real git.
      await writeFile(path.join(dir, 'f.txt'), 'a\nB2\n');
      git(dir, 'add', 'f.txt');

      // Act
      runGit(['-C', dir, '-c', 'core.editor=true', 'revert', '--continue']);

      // Assert — git finished: no in-progress state remains.
      expect(hasState(dir, 'REVERT_HEAD')).toBe(false);
      expect(git(dir, 'rev-parse', 'HEAD:f.txt').trim().length).toBeGreaterThan(0);
    });
  });

  describe('Given a git-started multi-revert conflict, When repo.revert.continue runs', () => {
    it('Then repo.revert.continue finishes it (tsgit reads git abbreviated todo)', async () => {
      // Arrange — git starts the multi-revert and stops on the first conflict.
      const dir = pair.ours;
      const { c2, c3 } = buildRevertConflictRange(dir);
      tryRunGit(['-C', dir, '-c', 'core.editor=true', 'revert', c3, c2]);

      // Resolve, then hand the git-written sequencer off to tsgit.
      await writeFile(path.join(dir, 'f.txt'), 'a\nB2\n');
      git(dir, 'add', 'f.txt');
      const repo = await openRepository({ cwd: dir });

      // Act
      const done = await repo.revert.continue();

      // Assert
      expect(done.kind).toBe('reverted');
      expect(hasState(dir, 'REVERT_HEAD')).toBe(false);
      await repo.dispose();
    });
  });

  describe('Given a lone revert conflict aborted (no move), When both tools abort', () => {
    it('Then tsgit and git agree: branch reflog unchanged, HEAD records `reset: moving to`', async () => {
      // Arrange — reverting c3 alone conflicts (c4 re-touched line 1) and never
      // moves the branch; the seed is git-built + date-pinned on both repos.
      const { c3 } = buildRevertConflictRange(pair.peer);
      buildRevertConflictRange(pair.ours);
      const pre = git(pair.peer, 'rev-parse', 'refs/heads/main').trim();
      expect(git(pair.ours, 'rev-parse', 'refs/heads/main').trim()).toBe(pre);
      const branchTop = topReflogSubject(pair.peer, 'refs/heads/main');
      tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'revert', '--no-edit', c3]);
      const repo = await openRepository({ cwd: pair.ours });
      const stop = await repo.revert.run({ commits: [c3] });
      expect(stop.kind).toBe('conflict');

      // Act — abort on both tools; the branch stays at `pre` (no move)
      runGit(['-C', pair.peer, 'revert', '--abort']);
      await repo.revert.abort();
      await repo.dispose();

      // Assert — git writes no branch entry on a no-move, but logs HEAD; tsgit matches
      expect(topReflogSubject(pair.peer, 'refs/heads/main')).toBe(branchTop);
      expect(topReflogSubject(pair.ours, 'refs/heads/main')).toBe(branchTop);
      expect(topReflogSubject(pair.peer, 'HEAD')).toBe(`reset: moving to ${pre}`);
      expect(topReflogSubject(pair.ours, 'HEAD')).toBe(topReflogSubject(pair.peer, 'HEAD'));
    });
  });

  describe('Given a merge commit reverted with no mainline, When revert is attempted', () => {
    it('Then both git and tsgit refuse', async () => {
      // Arrange
      const dir = pair.ours;
      const mergeId = buildMergeRepo(dir);
      const peerRefusal = tryRunGit(['-C', dir, 'revert', mergeId]);
      const repo = await openRepository({ cwd: dir });

      // Act
      let oursCode: string | undefined;
      try {
        await repo.revert.run({ commits: [mergeId] });
      } catch (err) {
        oursCode = (err as { data?: { code?: string } }).data?.code;
      }

      // Assert
      expect(peerRefusal.ok).toBe(false);
      expect(oursCode).toBe('REVERT_MERGE_NO_MAINLINE');
      await repo.dispose();
    });
  });

  describe('Given a range stopped at a merge commit that left no REVERT_HEAD', () => {
    /** On the merge tip, reverts its first parent, then stops refusing the merge, in git and in tsgit alike. */
    const stopAtMergeInBothTools = async (): Promise<Repository> => {
      const mergeOfPeer = buildMergeRepo(pair.peer);
      const mergeOfOurs = buildMergeRepo(pair.ours);
      for (const dir of [pair.peer, pair.ours]) git(dir, 'checkout', '-q', 'feature');
      const firstParent = (dir: string): string => git(dir, 'rev-parse', 'feature^1').trim();
      const peerRun = tryRunGit([
        ...['-C', pair.peer, '-c', 'core.editor=true', 'revert'],
        firstParent(pair.peer),
        mergeOfPeer,
      ]);
      expect(peerRun.ok).toBe(false);
      const repo = await openRepository({ cwd: pair.ours });
      const oursRun = await repo.revert
        .run({ commits: [firstParent(pair.ours), mergeOfOurs] })
        .catch(errorDataCode);
      expect(oursRun).toBe('REVERT_MERGE_NO_MAINLINE');
      return repo;
    };

    const stateOf = (dir: string) => ({
      subjects: git(dir, 'log', '--format=%s', '-3'),
      tree: git(dir, 'rev-parse', 'HEAD^{tree}').trim(),
      status: git(dir, 'status', '--porcelain'),
      sequencer: hasState(dir, 'sequencer'),
    });

    describe('When both tools continue with a clean index', () => {
      it('Then both drop the merge, finish, and leave the same state', async () => {
        // Arrange
        const repo = await stopAtMergeInBothTools();
        const sut = repo.revert;

        // Act
        const gitRun = tryRunGitWithExit([
          ...['-C', pair.peer, '-c', 'core.editor=true', 'revert', '--continue'],
        ]);
        const result = await sut.continue();
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result).toMatchObject({ kind: 'reverted', commits: [] });
        expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
        expect(stateOf(pair.peer).sequencer).toBe(false);
      });
    });

    describe('When both tools continue with a staged change', () => {
      it('Then both refuse and keep the sequencer and the staged change', async () => {
        // Arrange
        const repo = await stopAtMergeInBothTools();
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'staged.txt', 'staged\n');
          git(dir, 'add', 'staged.txt');
        }
        const sut = repo.revert;

        // Act
        const gitRun = tryRunGitWithExit([
          ...['-C', pair.peer, '-c', 'core.editor=true', 'revert', '--continue'],
        ]);
        const refusal = await sut.continue().catch(errorDataCode);
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(refusal).toBe('WORKING_TREE_DIRTY');
        expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
        expect(stateOf(pair.peer).sequencer).toBe(true);
        expect(stateOf(pair.peer).status).toBe('A  staged.txt\n');
      });
    });
  });

  describe('Given a staged change on an untouched path, When repo.revert.run reverts with noCommit', () => {
    it('Then tsgit matches git: the revert is staged next to the unrelated change', async () => {
      // Arrange
      runGit(['init', '-q', '-b', 'main', pair.peer]);
      configGit(pair.peer);
      writeWork(pair.peer, 'f.txt', 'v1\n');
      git(pair.peer, 'add', 'f.txt');
      gitCommit(pair.peer, 'base');
      writeWork(pair.peer, 'f.txt', 'v2\n');
      git(pair.peer, 'add', 'f.txt');
      gitCommit(pair.peer, 'change f');
      writeWork(pair.peer, 'other.txt', 'staged\n');
      git(pair.peer, 'add', 'other.txt');
      git(pair.peer, 'revert', '-n', 'HEAD');

      const repo = await openRepository({ cwd: pair.ours });
      await repo.init();
      configGit(pair.ours);
      await writeFile(path.join(pair.ours, 'f.txt'), 'v1\n');
      await repo.add(['f.txt']);
      await repo.commit({ message: 'base', author: AUTHOR, committer: AUTHOR });
      await writeFile(path.join(pair.ours, 'f.txt'), 'v2\n');
      await repo.add(['f.txt']);
      await repo.commit({ message: 'change f', author: AUTHOR, committer: AUTHOR });
      await writeFile(path.join(pair.ours, 'other.txt'), 'staged\n');
      await repo.add(['other.txt']);

      // Act
      const result = await repo.revert.run({ commits: ['HEAD'], noCommit: true });

      // Assert
      expect(result.kind).toBe('no-commit');
      expect(git(pair.ours, 'ls-files', '-s')).toBe(git(pair.peer, 'ls-files', '-s'));
      await repo.dispose();
    });
  });
});

// ── git-CLI scenario builders ───────────────────────────────────────────────

/**
 * Linear `main`: c1 base, c2 (line 2), c3 (line 1), c4 (line 1 again). Reverting
 * c3 conflicts (c4 re-touched line 1). Returns the c2 / c3 oids. HEAD left on c4.
 */
function buildRevertConflictRange(dir: string): { c2: string; c3: string } {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'f.txt', 'a\nb\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'c1 base');
  writeWork(dir, 'f.txt', 'a\nB2\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'c2 line2');
  const c2 = git(dir, 'rev-parse', 'HEAD').trim();
  writeWork(dir, 'f.txt', 'A3\nB2\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'c3 line1');
  const c3 = git(dir, 'rev-parse', 'HEAD').trim();
  writeWork(dir, 'f.txt', 'A4\nB2\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'c4 line1 again');
  return { c2, c3 };
}

/** A repo whose `feature` tip is a merge commit; returns the merge oid. HEAD left on main. */
function buildMergeRepo(dir: string): string {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'base.txt', 'base\n');
  git(dir, 'add', 'base.txt');
  gitCommit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  writeWork(dir, 'f1.txt', 'f1\n');
  git(dir, 'add', 'f1.txt');
  gitCommit(dir, 'c1');
  git(dir, 'checkout', '-q', '-b', 'side', 'main');
  writeWork(dir, 's1.txt', 's1\n');
  git(dir, 'add', 's1.txt');
  gitCommit(dir, 's1');
  git(dir, 'checkout', '-q', 'feature');
  runGit(['-C', dir, '-c', 'core.editor=true', 'merge', '--no-ff', '-m', 'merge side', 'side']);
  const mergeId = git(dir, 'rev-parse', 'HEAD').trim();
  git(dir, 'checkout', '-q', 'main');
  return mergeId;
}

// ── mode-only sides and held paths, against twin histories ──────────────────

const revertTwins = async ({ peer, ours }: PeerPair): Promise<TwinRuns> => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, 'revert', '--no-edit', 'side']);
  const repo = await openRepository({ cwd: ours });
  const outcome = await repo.revert
    .run({ commits: ['side'] })
    .then((result) => result.kind, errorDataCode);
  await repo.dispose();
  return { exitCode, stderr, outcome };
};

/** The stop state without the commit ids, which carry the committer's clock. */
const revertState = (dir: string) => {
  const { head: _head, stopped: _stopped, ...rest } = twinState(dir);
  return {
    ...rest,
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    revertHead: existsSync(path.join(dir, '.git', 'REVERT_HEAD')),
    sequencer: existsSync(path.join(dir, '.git', 'sequencer')),
  };
};

describe.skipIf(!GIT_AVAILABLE)('revert interop — a lone revert that ends empty', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('revert-empty');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  describe('Given a commit whose change a later commit already undid', () => {
    describe('When both tools revert it alone', () => {
      it("Then both stop with git's message, no REVERT_HEAD and no sequencer", async () => {
        // Arrange
        runGit(['init', '-q', '-b', 'main', pair.peer]);
        configGit(pair.peer);
        for (const [name, subject] of [
          ['base', 'base'],
          ['extra', 'extra'],
        ] as const) {
          writeWork(pair.peer, name, `${name}\n`);
          git(pair.peer, 'add', name);
          gitCommit(pair.peer, subject);
        }
        git(pair.peer, 'rm', '-q', 'extra');
        gitCommit(pair.peer, 'remove extra');
        await cp(pair.peer, pair.ours, { recursive: true, verbatimSymlinks: true });
        const { exitCode } = tryRunGitWithExit(['-C', pair.peer, 'revert', '--no-edit', 'HEAD~1']);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        const result = await repo.revert.run({ commits: ['HEAD~1'] });
        await repo.dispose();

        // Assert
        expect(exitCode).toBe(1);
        expect(result.kind).toBe('empty');
        expect(readFileSync(path.join(pair.peer, '.git', 'MERGE_MSG'), 'utf8')).toMatch(
          /^Revert "extra"\n\nThis reverts commit [0-9a-f]{40}\.\n$/,
        );
        expect(revertState(pair.ours)).toEqual(revertState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('revert interop — a side that changes the mode only', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('revert-mode-only');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  describe.each([
    { kind: 'binary', attributes: '' },
    { kind: 'text', attributes: 'f merge=custom' },
    { kind: 'binary', attributes: 'f merge=custom' },
  ] as const)('Given a $kind file under the attributes "$attributes"', ({ kind, attributes }) => {
    const texts = TEXTS[kind];

    // `side`, the commit to revert, is the merge base, and its parent holds what the revert brings back.
    describe.each(modeOnlySides('the revert'))('When $who', ({ us, them, settled }) => {
      it('Then both tools keep the new content as an executable and run no driver', async () => {
        // Arrange
        await buildTwins(
          pair,
          withRest(
            { f: [them[0], texts[them[1]]] },
            { f: [us[0], texts[us[1]]] },
            { f: ['plain', texts.A] },
            attributes,
          ),
          [...IDENTITY_CONFIG, ['merge.custom.driver', MARKING_DRIVER]],
        );
        const sut = revertTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject(
          settled ? { exitCode: 1, outcome: 'empty' } : { exitCode: 0, outcome: 'reverted' },
        );
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
        expect(onDisk(pair.peer, 'ran.txt')).toBeUndefined();
        expect(revertState(pair.ours)).toEqual(revertState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('revert interop — local changes to a conflicted file', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('revert-held');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const BINARY = withRest(
    { f: ['plain', 't\0'] },
    { f: ['plain', 'o\0'] },
    { f: ['plain', 'b\0'] },
  );
  const MODIFY_DELETE = withRest({}, { f: ['plain', 'B\n'] }, { f: ['plain', 'A\n'] });

  const HELD_ROWS = [
    { label: 'both change a binary file', history: BINARY, stages: '123' },
    { label: 'the revert deletes the file we change', history: MODIFY_DELETE, stages: '12' },
  ].flatMap((shape) => [EDITED, DELETED].map((change) => ({ ...shape, ...change })));

  describe.each(HELD_ROWS)('Given $label and our file $state', (row) => {
    describe('When both tools revert', () => {
      it('Then both stop on the conflict and leave the file as it stands', async () => {
        // Arrange
        await buildTwins(pair, row.history, IDENTITY_CONFIG);
        row.apply(pair, 'f');
        const sut = revertTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe(row.stages);
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(row.expected);
        expect(revertState(pair.ours)).toEqual(revertState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('revert interop — a driver that leaves no output', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('revert-driver-no-output');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  /** `c1` edits `f`, which `c4` edits again, so reverting `c1` runs the driver. */
  const buildDrivenRange = async (): Promise<ReadonlyArray<string>> => {
    const { peer } = pair;
    const edit = (file: string, text: string, tag: string): void => {
      writeFileSync(path.join(peer, file), `${text}\n`);
      git(peer, 'add', file);
      gitCommit(peer, tag);
      git(peer, 'tag', tag);
    };
    runGit(['init', '-q', '-b', 'main', peer]);
    configGit(peer);
    writeFileSync(path.join(peer, '.gitattributes'), 'f merge=custom\n');
    for (const file of ['f', 'g', 'h']) writeFileSync(path.join(peer, file), 'O\n');
    git(peer, 'add', '.');
    gitCommit(peer, 'base');
    edit('f', 'A', 'c1');
    edit('g', '1', 'c2');
    edit('h', '1', 'c3');
    edit('f', 'B', 'c4');
    git(peer, 'config', 'merge.custom.driver', 'rm %A');
    await cp(peer, pair.ours, { recursive: true });
    return ['c3', 'c1', 'c2'].map((tag) => git(peer, 'rev-parse', tag).trim());
  };

  const bothRevert = async (): Promise<{ gitExit: number; outcome: string | undefined }> => {
    const commits = await buildDrivenRange();
    const gitRun = tryRunGitWithExit(['-C', pair.peer, 'revert', ...commits]);
    const repo = await openRepository({ cwd: pair.ours });
    const outcome = await repo.revert.run({ commits }).then(
      () => undefined,
      (error: unknown) => errorDataCode(error),
    );
    await repo.dispose();
    return { gitExit: gitRun.exitCode, outcome };
  };

  /** The sequencer files, with the revert of `c3` named `<HEAD>` and the todo's oids cut to git's 7 characters. */
  const stopOf = (dir: string) => {
    const head = git(dir, 'rev-parse', 'HEAD').trim();
    const at = path.join(dir, '.git', 'sequencer');
    return {
      reverted: git(dir, 'log', '--format=%s %P', '-2').replaceAll(head, '<HEAD>'),
      revertHead: existsSync(path.join(dir, '.git', 'REVERT_HEAD')),
      files: existsSync(at)
        ? Object.fromEntries(
            readdirSync(at)
              .sort()
              .map((name) => [
                name,
                readFileSync(path.join(at, name), 'utf8')
                  .replaceAll(head, '<HEAD>')
                  .replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1'),
              ]),
          )
        : undefined,
    };
  };

  /** The end state without commit ids, which carry the committer's clock. */
  const endOf = (dir: string) => ({
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    subjects: git(dir, 'log', '--format=%s', '-4'),
    sequencer: existsSync(path.join(dir, '.git', 'sequencer')),
    revertHead: existsSync(path.join(dir, '.git', 'REVERT_HEAD')),
    status: git(dir, 'status', '--short'),
  });

  describe('Given a driver that removes %A, When both tools revert the first commit of a sequence', () => {
    it('Then both stop on it with the sequencer rescheduled as git leaves it', async () => {
      // Arrange
      const sut = bothRevert;

      // Act
      const result = await sut();

      // Assert
      expect(result).toEqual({ gitExit: 128, outcome: 'MERGE_STRATEGY_FAILED' });
      expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
      expect(Object.keys(stopOf(pair.peer).files ?? {})).toEqual(['abort-safety', 'head', 'todo']);
      expect(stopOf(pair.peer).revertHead).toBe(false);
    });

    it('Then --continue drops the failed revert and reverts the rest in both', async () => {
      // Arrange
      await bothRevert();
      for (const dir of [pair.peer, pair.ours])
        git(dir, 'config', 'merge.custom.driver', 'cp %B %A');
      const repo = await openRepository({ cwd: pair.ours });
      const sut = repo.revert;

      // Act
      const gitRun = tryRunGitWithExit(['-C', pair.peer, 'revert', '--continue']);
      const result = await sut.continue();
      await repo.dispose();

      // Assert
      expect(gitRun.exitCode).toBe(0);
      expect(result.kind).toBe('reverted');
      expect(endOf(pair.ours)).toEqual(endOf(pair.peer));
    });

    it('Then --abort restores the original HEAD in both', async () => {
      // Arrange
      await bothRevert();
      const repo = await openRepository({ cwd: pair.ours });
      const sut = repo.revert;

      // Act
      const gitRun = tryRunGitWithExit(['-C', pair.peer, 'revert', '--abort']);
      await sut.abort();
      await repo.dispose();

      // Assert
      expect(gitRun.exitCode).toBe(0);
      expect(endOf(pair.ours)).toEqual(endOf(pair.peer));
      expect(endOf(pair.peer).sequencer).toBe(false);
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('revert interop — a later revert that fails to run', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('revert-later-failure');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  /** `c1` edits `f`, `c2` edits `g`; `g` then holds an unstaged edit the revert of `c2` would overwrite. */
  const buildOverwriteTwins = async (): Promise<ReadonlyArray<string>> => {
    const { peer } = pair;
    runGit(['init', '-q', '-b', 'main', peer]);
    configGit(peer);
    for (const file of ['f', 'g']) writeWork(peer, file, 'O\n');
    git(peer, 'add', '.');
    gitCommit(peer, 'base');
    for (const [file, tag] of [
      ['f', 'c1'],
      ['g', 'c2'],
    ] as const) {
      writeWork(peer, file, `${tag}\n`);
      git(peer, 'add', file);
      gitCommit(peer, tag);
      git(peer, 'tag', tag);
    }
    writeWork(peer, 'g', 'LOCAL\n');
    await cp(peer, pair.ours, { recursive: true });
    return ['c1', 'c2'].map((tag) => git(peer, 'rev-parse', tag).trim());
  };

  /** The sequencer files with the start HEAD named `<HEAD>` and the todo's oids cut to git's 7 characters. */
  const stopOf = (dir: string) => {
    const head = git(dir, 'rev-parse', 'HEAD').trim();
    const at = path.join(dir, '.git', 'sequencer');
    return {
      subjects: git(dir, 'log', '--format=%s', '-3'),
      revertHead: existsSync(path.join(dir, '.git', 'REVERT_HEAD')),
      files: existsSync(at)
        ? Object.fromEntries(
            readdirSync(at)
              .sort()
              .map((name) => [
                name,
                readFileSync(path.join(at, name), 'utf8')
                  .replaceAll(head, '<HEAD>')
                  .replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1'),
              ]),
          )
        : undefined,
    };
  };

  const bothRevert = async (): Promise<{ gitExit: number; outcome: string | undefined }> => {
    const commits = await buildOverwriteTwins();
    const gitRun = tryRunGitWithExit(['-C', pair.peer, 'revert', ...commits]);
    const repo = await openRepository({ cwd: pair.ours });
    const outcome = await repo.revert.run({ commits }).then(
      () => undefined,
      (error: unknown) => errorDataCode(error),
    );
    await repo.dispose();
    return { gitExit: gitRun.exitCode, outcome };
  };

  describe('Given an unstaged edit the second revert would overwrite, When both tools revert both commits', () => {
    it('Then both stop with the sequencer rescheduled on the second revert', async () => {
      // Arrange
      const sut = bothRevert;

      // Act
      const result = await sut();

      // Assert
      expect(result).toEqual({ gitExit: 128, outcome: 'WORKING_TREE_DIRTY' });
      expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
      expect(Object.keys(stopOf(pair.peer).files ?? {})).toEqual(['abort-safety', 'head', 'todo']);
      expect(stopOf(pair.peer).revertHead).toBe(false);
    });

    it('Then --abort restores the original HEAD in both', async () => {
      // Arrange
      await bothRevert();
      const sut = await openRepository({ cwd: pair.ours });

      // Act
      const gitRun = tryRunGitWithExit(['-C', pair.peer, 'revert', '--abort']);
      await sut.revert.abort();
      await sut.dispose();

      // Assert
      expect(gitRun.exitCode).toBe(0);
      expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
      expect(stopOf(pair.peer).files).toBeUndefined();
      expect(git(pair.ours, 'rev-parse', 'HEAD')).toBe(git(pair.peer, 'rev-parse', 'HEAD'));
    });
  });
});

// ── the no-commit state, against a twin seed ────────────────────────────────

describe.skipIf(!GIT_AVAILABLE)('no-commit state interop', { timeout: 60_000 }, () => {
  let root: string;
  let seed: string;

  beforeAll(() => {
    root = makeScratchRoot('no-commit-revert');
    seed = buildNoCommitSeed(root);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const ROWS = [
    {
      label: 'rv1-commit-message',
      title: 'a revert that did not commit, then a commit with a message',
      git: [
        ['revert', '-n', 'HEAD'],
        ['commit', '-qm', 'given'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD'], noCommit: true });
        await repo.commit({ message: 'given' });
      },
    },
    {
      label: 'rvN-abort',
      title: 'a stopped no-commit revert sequence, aborted',
      git: [
        ['revert', '-n', 'HEAD', 'HEAD~2'],
        ['revert', '--abort'],
      ],
      ours: async (repo: Repository) => {
        const stopped = await repo.revert.run({ commits: ['HEAD', 'HEAD~2'], noCommit: true });
        expect(stopped.kind).toBe('conflict');
        await repo.revert.abort();
      },
    },
    {
      label: 'rvNX-abort',
      title: 'a no-commit revert sequence stopped on its first revert, aborted',
      git: [
        ['revert', '-n', 'HEAD~2', 'HEAD~1'],
        ['revert', '--abort'],
      ],
      ours: async (repo: Repository) => {
        const stopped = await repo.revert.run({ commits: ['HEAD~2', 'HEAD~1'], noCommit: true });
        expect(stopped.kind).toBe('conflict');
        await repo.revert.abort();
      },
    },
    {
      label: 'rv1',
      title: 'a clean no-commit revert',
      git: [['revert', '-n', 'HEAD']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD'], noCommit: true });
      },
    },
    {
      label: 'rv1-commit',
      title: 'a clean no-commit revert, then a commit that takes the draft',
      git: [['revert', '-n', 'HEAD'], ['commit']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD'], noCommit: true });
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'rv1-continue',
      title: 'a clean no-commit revert, then --continue',
      git: [
        ['revert', '-n', 'HEAD'],
        ['revert', '--continue'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD'], noCommit: true });
        const resumed = await repo.revert.continue();
        expect(resumed.kind).toBe('reverted');
      },
    },
    {
      label: 'rv1-abort',
      title: 'a clean no-commit revert, then --abort',
      git: [
        ['revert', '-n', 'HEAD'],
        ['revert', '--abort'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD'], noCommit: true });
        await repo.revert.abort();
      },
    },
    {
      label: 'rv1-skip',
      title: 'a clean no-commit revert, then --skip',
      git: [
        ['revert', '-n', 'HEAD'],
        ['revert', '--skip'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD'], noCommit: true });
        const skipped = await repo.revert.skip();
        expect(skipped).toMatchObject({ kind: 'reverted', commits: [] });
      },
    },
    {
      label: 'rvX',
      title: 'a conflicted no-commit revert',
      git: [['revert', '-n', 'HEAD~1']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~1'], noCommit: true });
      },
    },
    {
      label: 'rvX-commit',
      title: 'a conflicted no-commit revert, resolved, then a commit that takes the draft',
      git: [['revert', '-n', 'HEAD~1'], ['add', 'c'], ['commit']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~1'], noCommit: true });
        await repo.add(['c']);
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'rvX-abort',
      title: 'a conflicted no-commit revert, then --abort',
      git: [
        ['revert', '-n', 'HEAD~1'],
        ['revert', '--abort'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~1'], noCommit: true });
        await repo.revert.abort();
      },
    },
    {
      label: 'rvX-continue',
      title: 'a conflicted no-commit revert, resolved, then --continue',
      git: [
        ['revert', '-n', 'HEAD~1'],
        ['add', 'c'],
        ['revert', '--continue'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~1'], noCommit: true });
        await repo.add(['c']);
        const resumed = await repo.revert.continue();
        expect(resumed.kind).toBe('reverted');
      },
    },
    {
      label: 'rvN',
      title: 'a no-commit revert sequence stopped on its second revert',
      git: [['revert', '-n', 'HEAD', 'HEAD~2']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD', 'HEAD~2'], noCommit: true });
      },
    },
    {
      label: 'rvN-commit',
      title: 'a stopped no-commit revert sequence, then a commit refused over the conflict',
      git: [['revert', '-n', 'HEAD', 'HEAD~2'], ['commit']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD', 'HEAD~2'], noCommit: true });
        const refusal = await repo.commit({ message: '' }).catch(errorDataCode);
        expect(refusal).toBe('MERGE_HAS_CONFLICTS');
      },
    },
    {
      label: 'rvNX',
      title: 'a no-commit revert sequence stopped on its first revert',
      git: [['revert', '-n', 'HEAD~2', 'HEAD~1']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~2', 'HEAD~1'], noCommit: true });
      },
    },
    {
      label: 'rvNX-cont',
      title:
        'a stopped no-commit revert sequence, resolved, then --continue stops on the next revert',
      git: [
        ['revert', '-n', 'HEAD~2', 'HEAD~1'],
        ['add', 'c'],
        ['revert', '--continue'],
      ],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~2', 'HEAD~1'], noCommit: true });
        await repo.add(['c']);
        const resumed = await repo.revert.continue();
        expect(resumed.kind).toBe('conflict');
      },
    },
    {
      label: 'rvNX-commit',
      title: 'a stopped no-commit revert sequence, resolved, then a commit taking the draft',
      git: [['revert', '-n', 'HEAD~2', 'HEAD~1'], ['add', 'c'], ['commit']],
      ours: async (repo: Repository) => {
        await repo.revert.run({ commits: ['HEAD~2', 'HEAD~1'], noCommit: true });
        await repo.add(['c']);
        await repo.commit({ message: '' });
      },
    },
  ].flatMap((row) => [[row.label, row.title, row] as const]);

  describe.each(ROWS)('Given %s, %s', (_label, _title, row) => {
    describe('When both tools run it', () => {
      it("Then the state matches git's", async () => {
        // Arrange
        const twins = copyTwins(seed, root, row.label);
        runGitSteps(twins.git, row.git);
        const repo = await openRepository({ cwd: twins.ours });
        const sut = () => withFixedClock(() => row.ours(repo));

        // Act
        await sut();
        await repo.dispose();

        // Assert
        expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
      });
    });
  });
});

// ── the cleanup mode of a revert sequence ───────────────────────────────────

describe.skipIf(!GIT_AVAILABLE)(
  'revert interop — the cleanup mode of a sequence',
  { timeout: 60_000 },
  () => {
    let root = '';
    let histories = 0;

    beforeAll(() => {
      root = makeScratchRoot('revert-cleanup');
    });
    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const open = trackedRepositories();

    type Twins = { readonly git: string; readonly ours: string };

    const commitEdit = (dir: string, tag: string, file: string, text: string): void => {
      writeWork(dir, file, text);
      runGitSteps(dir, [
        ['add', file],
        ['commit', '-qm', tag],
        ['tag', tag],
      ]);
    };

    /** Reverting cf or kf clashes with the top commit; reverting one does not. */
    const buildClashHistory = (dir: string): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      runGitSteps(dir, [
        ['config', 'user.name', 'a'],
        ['config', 'user.email', 'a@a'],
      ]);
      writeWork(dir, 'f', 'base\n');
      writeWork(dir, 'k', 'base\n');
      runGitSteps(dir, [
        ['add', '.'],
        ['commit', '-qm', 'base'],
      ]);
      commitEdit(dir, 'cf', 'f', 'cf\n');
      commitEdit(dir, 'one', 'n', 'one\n');
      commitEdit(dir, 'kf', 'k', 'kf\n');
      writeWork(dir, 'f', 'top\n');
      writeWork(dir, 'k', 'top\n');
      runGitSteps(dir, [['commit', '-qam', 'top']]);
    };

    const twinsOf = (label: string): Twins => {
      histories += 1;
      const seed = path.join(root, `seed-${histories}`);
      buildClashHistory(seed);
      return copyTwins(seed, root, `${label}-${histories}`);
    };

    const appendConfig = (twins: Twins, block: string): void => {
      for (const dir of [twins.git, twins.ours]) {
        appendFileSync(path.join(dir, '.git', 'config'), block);
      }
    };

    const stripConfigured = (twins: Twins): void => {
      for (const dir of [twins.git, twins.ours]) {
        runGitSteps(dir, [['config', 'commit.cleanup', 'strip']]);
      }
    };

    const resolveClash = (dir: string): void => {
      writeWork(dir, 'f', 'resolved\n');
      runGitSteps(dir, [['add', 'f']]);
    };

    const peerRevert = (dir: string, args: ReadonlyArray<string>) =>
      runGitStep(dir, ['revert', ...args]);

    const stopBoth = async (twins: Twins, commits: ReadonlyArray<string>, noCommit: boolean) => {
      const repo = await open({ cwd: twins.ours });
      const peer = peerRevert(twins.git, [...(noCommit ? ['-n'] : []), ...commits]);
      const result = await withFixedClock(() => repo.revert.run({ commits, noCommit }));
      return { repo, peer, result };
    };

    const CLEANUP = '[commit]\n\tcleanup\n';

    /** What each tool refused with and left behind; git's refusal reads as the data ours should carry. */
    const refusalsOf = async (
      twins: Twins,
      args: ReadonlyArray<string>,
      act: () => Promise<unknown>,
    ) => {
      const peer = peerRevert(twins.git, args);
      const caught = await withFixedClock(act).catch((error: unknown) => error);
      const config = path.join(twins.ours, '.git', 'config');
      const isRefused =
        peer.exitCode === 128 && peer.stderr.includes("missing value for 'commit.cleanup'");
      const missingValue = {
        code: 'CONFIG_MISSING_VALUE',
        key: 'commit.cleanup',
        source: config,
        line: readFileSync(config, 'utf8').split('\n').indexOf('\tcleanup') + 1,
      };
      return {
        ours: { refusal: (caught as TsgitError).data, state: noCommitState(twins.ours) },
        git: { refusal: isRefused ? missingValue : peer, state: noCommitState(twins.git) },
      };
    };

    describe.each([
      { verb: 'a run', args: ['one'], input: { commits: ['one'] } },
      { verb: 'a no-commit run', args: ['-n', 'one'], input: { commits: ['one'], noCommit: true } },
      { verb: 'a sequence', args: ['one', 'cf'], input: { commits: ['one', 'cf'] } },
    ])('Given a valueless commit.cleanup and $verb', ({ verb, args, input }) => {
      describe('When both tools revert', () => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsOf(`valueless ${verb}`);
          appendConfig(twins, CLEANUP);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.revert.run;

          // Act
          const result = await refusalsOf(twins, args, () => sut(input));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe.each([
      {
        verb: '--continue',
        settle: resolveClash,
        run: (repo: Repository) => repo.revert.continue(),
      },
      {
        verb: '--skip',
        settle: (_dir: string): void => undefined,
        run: (repo: Repository) => repo.revert.skip(),
      },
      {
        verb: '--abort',
        settle: (_dir: string): void => undefined,
        run: (repo: Repository) => repo.revert.abort(),
      },
    ])('Given a stopped sequence and a commit.cleanup that loses its value', (row) => {
      describe(`When both tools run ${row.verb}`, () => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsOf(`valueless stop ${row.verb}`);
          const { repo } = await stopBoth(twins, ['cf', 'one'], false);
          row.settle(twins.git);
          row.settle(twins.ours);
          appendConfig(twins, CLEANUP);
          const sut = row.run;

          // Act
          const result = await refusalsOf(twins, [row.verb], () => sut(repo));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe('Given commit.cleanup scissors and a revert that conflicts', () => {
      describe.each([false, true])('When both tools run it with no-commit %s', (noCommit) => {
        it('Then every state file is the same', async () => {
          // Arrange
          const twins = twinsOf(`scissors ${noCommit}`);
          for (const dir of [twins.git, twins.ours]) {
            runGitSteps(dir, [['config', 'commit.cleanup', 'scissors']]);
          }
          const sut = stopBoth;

          // Act
          const { peer, result } = await sut(twins, ['cf'], noCommit);

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer.exitCode).toBe(1);
          expect(result.kind).toBe('conflict');
          expect(expected.state.MERGE_MSG).toContain(
            '# ------------------------ >8 ------------------------\n',
          );
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });
    });

    describe('Given commit.cleanup strip and a sequence that conflicts', () => {
      describe.each([
        { noCommit: false, lines: '' },
        { noCommit: true, lines: '\tno-commit = true\n' },
      ])('When both tools run it with no-commit $noCommit', ({ noCommit, lines }) => {
        it('Then every state file is the same', async () => {
          // Arrange
          const twins = twinsOf(`stored ${noCommit}`);
          stripConfigured(twins);
          const sut = stopBoth;

          // Act
          const { peer, result } = await sut(twins, ['cf', 'one'], noCommit);

          // Assert
          const expected = `[options]\n${lines}\tdefault-msg-cleanup = strip\n`;
          expect(peer.exitCode).toBe(1);
          expect(result.kind).toBe('conflict');
          expect(noCommitState(twins.ours).state['sequencer/opts']).toBe(expected);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const headLog = (dir: string): string =>
      readFileSync(path.join(dir, '.git', 'logs', 'HEAD'), 'utf8').replace(/^.*\t/gm, '');

    describe.each([
      { comment: 'R', logged: 'revert: This reverts commit ' },
      { comment: 'T', logged: 'revert: Revert "one"' },
      { comment: ';', logged: 'revert: Revert "one"' },
    ])('Given commit.cleanup strip and core.commentString $comment', ({ comment, logged }) => {
      describe('When both tools revert', () => {
        it('Then the lines it opens leave the commit and the reflog', async () => {
          // Arrange
          const twins = twinsOf('comment');
          stripConfigured(twins);
          appendConfig(twins, `[core]\n\tcommentString = "${comment}"\n`);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.revert.run;

          // Act
          const peer = peerRevert(twins.git, ['one']);
          await withFixedClock(() => sut({ commits: ['one'] }));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(headLog(twins.git)).toContain(logged);
          expect(headLog(twins.ours)).toBe(headLog(twins.git));
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    /** The commit under `rev` again, under another message; the twins share its id. */
    const retitled = (twins: Twins, rev: string, title: string): string => {
      const args = ['commit-tree', `${rev}^{tree}`, '-p', `${rev}^`, '-m', title];
      const [id] = [twins.git, twins.ours].map((dir) => runGitStep(dir, args).stdout.trim());
      return id as string;
    };

    describe.each([
      { title: 'say "hi"', reverted: 'Revert "say "hi""' },
      { title: 'a\\b', reverted: 'Revert "a\\b"' },
      { title: 'Revert "x"', reverted: 'Reapply "x"' },
      { title: 'Revert "x', reverted: 'Reapply "x' },
      { title: 'Revert "x" and more', reverted: 'Reapply "x" and more' },
      { title: 'Revert "Revert "x""', reverted: 'Revert "Revert "Revert "x"""' },
      { title: 'Reapply "x"', reverted: 'Revert "Reapply "x""' },
      { title: 'revert "x"', reverted: 'Revert "revert "x""' },
    ])('Given a commit titled $title', ({ title, reverted }) => {
      describe('When both tools revert it', () => {
        it('Then the commit and the reflog carry the title git writes', async () => {
          // Arrange
          const twins = twinsOf('title');
          const source = retitled(twins, 'one', title);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.revert.run;

          // Act
          const peer = peerRevert(twins.git, [source]);
          await withFixedClock(() => sut({ commits: [source] }));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(headLog(twins.git).endsWith(`\nrevert: ${reverted}\n`)).toBe(true);
          expect(headLog(twins.ours)).toBe(headLog(twins.git));
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given a commit titled Revert "x" whose revert conflicts', () => {
      const TITLE = 'Revert "x"';

      describe('When both tools revert it', () => {
        it('Then MERGE_MSG carries the title git writes', async () => {
          // Arrange
          const twins = twinsOf('title-stop');
          const source = retitled(twins, 'cf', TITLE);
          const sut = stopBoth;

          // Act
          const { peer, result } = await sut(twins, [source], false);

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer.exitCode).toBe(1);
          expect(result.kind).toBe('conflict');
          expect(expected.state.MERGE_MSG?.startsWith('Reapply "x"\n\n')).toBe(true);
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });

      describe('When both tools continue the resolved conflict', () => {
        it('Then the commit and the reflog carry the title git writes', async () => {
          // Arrange
          const twins = twinsOf('title-continue');
          const { repo } = await stopBoth(twins, [retitled(twins, 'cf', TITLE)], false);
          resolveClash(twins.git);
          resolveClash(twins.ours);
          const sut = repo.revert.continue;

          // Act
          const peer = peerRevert(twins.git, ['--continue']);
          await withFixedClock(() => sut());

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(headLog(twins.git).endsWith('\ncommit: Reapply "x"\n')).toBe(true);
          expect(headLog(twins.ours)).toBe(headLog(twins.git));
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given a sequence stopped under strip and core.commentString T, then no mode', () => {
      describe('When both tools skip', () => {
        it('Then the next revert is cleaned by the stored mode', async () => {
          // Arrange
          const twins = twinsOf('comment-stored');
          stripConfigured(twins);
          appendConfig(twins, '[core]\n\tcommentString = "T"\n');
          const { repo } = await stopBoth(twins, ['cf', 'one'], false);
          for (const dir of [twins.git, twins.ours]) {
            runGitSteps(dir, [['config', '--unset', 'commit.cleanup']]);
          }
          const sut = repo.revert.skip;

          // Act
          const peer = peerRevert(twins.git, ['--skip']);
          await withFixedClock(() => sut());

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer.exitCode).toBe(0);
          expect(expected.commit.endsWith('\n\nRevert "one"\n')).toBe(true);
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });
    });

    describe('Given commit.cleanup scissors, then a word git does not know', () => {
      describe('When both tools stop a sequence on a conflict', () => {
        it('Then the stored mode and the cut line are the same', async () => {
          // Arrange
          const twins = twinsOf('words');
          appendConfig(twins, '[commit]\n\tcleanup = scissors\n\tcleanup = bogus\n');
          const sut = stopBoth;

          // Act
          const { peer } = await sut(twins, ['cf', 'one'], false);

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer.exitCode).toBe(1);
          expect(expected.state['sequencer/opts']).toContain('default-msg-cleanup = scissors\n');
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });
    });

    const storedByHand = async (label: string, entries: string) => {
      const twins = twinsOf(label);
      const { repo } = await stopBoth(twins, ['cf', 'kf'], false);
      for (const dir of [twins.git, twins.ours]) {
        writeFileSync(path.join(dir, '.git', 'sequencer', 'opts'), `[options]\n${entries}`);
      }
      return { twins, repo };
    };

    const BOGUS = '\tdefault-msg-cleanup = bogus\n';

    /** A lone conflict beside a hand-written options file and no todo. */
    const loneStopWith = async (entries: string) => {
      const twins = twinsOf('lone-options');
      const { repo } = await stopBoth(twins, ['cf'], false);
      for (const dir of [twins.git, twins.ours]) {
        mkdirSync(path.join(dir, '.git', 'sequencer'));
        writeFileSync(path.join(dir, '.git', 'sequencer', 'opts'), `[options]\n${entries}`);
      }
      return { twins, repo };
    };

    describe('Given a lone stop and opts holding bogus by hand', () => {
      describe('When both tools continue the resolved conflict', () => {
        it('Then both refuse before committing and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await loneStopWith(BOGUS);
          resolveClash(twins.git);
          resolveClash(twins.ours);
          const sut = repo.revert.continue;

          // Act
          const peer = peerRevert(twins.git, ['--continue']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('Invalid cleanup mode bogus\n');
          expect((caught as TsgitError).data.code).toBe('CONFIG_INVALID_ENUM_VALUE');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });

      describe('When both tools skip', () => {
        it('Then both refuse after the reset and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await loneStopWith(BOGUS);
          const sut = repo.revert.skip;

          // Act
          const peer = peerRevert(twins.git, ['--skip']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('Invalid cleanup mode bogus\n');
          expect((caught as TsgitError).data.code).toBe('CONFIG_INVALID_ENUM_VALUE');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given opts holding default by hand and a second conflict ahead', () => {
      describe('When both tools skip', () => {
        it('Then both stop again and keep the file byte for byte', async () => {
          // Arrange
          const entries = '\tdefault-msg-cleanup = default\n';
          const { twins, repo } = await storedByHand('second stop', entries);
          const sut = repo.revert.skip;

          // Act
          const peer = peerRevert(twins.git, ['--skip']);
          const result = await withFixedClock(() => sut());

          // Assert
          expect(peer.exitCode).toBe(1);
          expect(result.kind).toBe('conflict');
          expect(noCommitState(twins.ours).state['sequencer/opts']).toBe(`[options]\n${entries}`);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given opts holding bogus by hand', () => {
      describe('When both tools skip', () => {
        it('Then both refuse after the reset and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await storedByHand('bogus skip', BOGUS);
          const sut = repo.revert.skip;

          // Act
          const peer = peerRevert(twins.git, ['--skip']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('Invalid cleanup mode bogus\n');
          expect((caught as TsgitError).data.code).toBe('CONFIG_INVALID_ENUM_VALUE');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });

      describe('When both tools continue a resolved conflict', () => {
        it('Then both refuse before committing and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await storedByHand('bogus continue', BOGUS);
          resolveClash(twins.git);
          resolveClash(twins.ours);
          const sut = repo.revert.continue;

          // Act
          const peer = peerRevert(twins.git, ['--continue']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('Invalid cleanup mode bogus\n');
          expect((caught as TsgitError).data.code).toBe('CONFIG_INVALID_ENUM_VALUE');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });

      describe('When both tools abort', () => {
        it('Then both return and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await storedByHand('bogus abort', BOGUS);
          const sut = repo.revert.abort;

          // Act
          const peer = peerRevert(twins.git, ['--abort']);
          await withFixedClock(() => sut());

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });
  },
);
