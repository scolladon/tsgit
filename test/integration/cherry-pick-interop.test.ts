/**
 * Cross-tool cherry-pick interop. Pins tsgit's `repo.cherryPick` against real
 * `git cherry-pick`:
 *   - clean single pick: resulting tree + preserved author + message + single
 *     parent parity;
 *   - bidirectional sequencer resume — a tsgit-started range finished by
 *     `git cherry-pick --continue`, and a git-started range finished by
 *     `repo.cherryPick.continue` — the proof of a git-byte-faithful,
 *     cross-tool-resumable `.git/sequencer/`;
 *   - merge-commit co-refusal (both tools reject a no-mainline merge pick);
 *   - abort reflog parity — a range that commits one pick then conflicts, aborted
 *     by both tools, writes the identical faithful `reset: moving to <oid>` entry.
 *
 * Commit OIDs embed the committer timestamp, so equivalence is asserted via the
 * host-independent tree readback (`git write-tree`) plus the preserved
 * author/message lines, not raw oids. The source author date is pinned on both
 * sides so the preserved author line is byte-comparable.
 *
 * @writes
 *   surface: cherryPick
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 *
 * @proves
 *   surface:        cherryPick, cherryPick.continue, cherryPick.abort
 *   bucket:         cross-tool-interop
 *   unique:         a pick sequencer either tool starts is resumable and abortable by the other, with the original author preserved
 *   interopSurface: sequencer, reflog
 */
import {
  appendFileSync,
  cpSync,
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
import { TsgitError } from '../../src/domain/error.js';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  findObjectWithPrefix,
  GIT_AVAILABLE,
  git,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  runGitEnvWithoutGlobalConfig,
  topReflogSubject,
  tryRunGit,
  tryRunGitWithExit,
  writeTreeOf,
} from './interop-helpers.js';
import {
  BINARY_CLASH,
  buildTwins,
  DELETED,
  EDITED,
  entryIn,
  forgetBlob,
  type HeldShape,
  heldChanges,
  heldUnread,
  IDENTITY_CONFIG,
  MARKING_DRIVER,
  MODE_CLASH,
  MODIFY_DELETE,
  modeOnlyHistory,
  modeOnlySides,
  onDisk,
  POSIX,
  RETARGETED,
  SYMLINK_CLASH,
  SYMLINK_OVER_FILE,
  stagesOf,
  stashTheSide,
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
  runGitSteps,
  withFixedClock,
} from './no-commit-state-fixtures.js';
import {
  buildHistory,
  indexState,
  listing,
  MERGE_FAMILY_ROWS,
  type Outcome,
  runGitOutcome,
  tsgitOutcomeOf,
} from './occupant-displacement-fixtures.js';
import { trackedRepositories } from './repository-lifecycle.js';

const AUTHOR = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;

/** Fixed author/committer date so the preserved-author line is byte-comparable across tools. */
const FIXED_DATE = '1700000000 +0000';

/** Configure a git repo deterministically (identity). */
const configGit = (dir: string): void => {
  git(dir, 'config', 'user.name', 'Ada');
  git(dir, 'config', 'user.email', 'ada@example.com');
};

/** Write a working-tree file synchronously (no git env involved). */
const writeWork = (dir: string, rel: string, content: string): void => {
  writeFileSync(path.join(dir, rel), content);
};

/** `git commit` with a pinned author identity + date (deterministic author line). */
const gitCommit = (dir: string, message: string): void => {
  runGit(['-C', dir, 'commit', '-q', '-m', message, '--author', 'Ada <ada@example.com>'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
};

/** The preserved author line + message + parent count (committer omitted: live timestamp). */
const commitShape = (dir: string): { author: string; message: string; parents: number } => {
  const raw = git(dir, 'cat-file', 'commit', 'HEAD');
  const lines = raw.split('\n');
  const author = lines.find((l) => l.startsWith('author ')) ?? '';
  const parents = lines.filter((l) => l.startsWith('parent ')).length;
  const blank = lines.indexOf('');
  const message = lines.slice(blank + 1).join('\n');
  return { author, message, parents };
};

/** A blob path resolves in HEAD's tree — proof the pick that introduced it landed. */
const headHasBlob = (dir: string, rel: string): boolean =>
  git(dir, 'cat-file', '-t', git(dir, 'rev-parse', `HEAD:${rel}`).trim()).trim() === 'blob';

describe.skipIf(!GIT_AVAILABLE)('cherry-pick interop', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('cherry-pick');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  describe('Given a feature commit picked onto main, When repo.cherryPick.run picks it', () => {
    it('Then tsgit matches git: resulting tree, preserved author, message, single parent', async () => {
      // Arrange — same history + same clean pick in both repos
      runGit(['init', '-q', '-b', 'main', pair.peer]);
      configGit(pair.peer);
      writeWork(pair.peer, 'base.txt', 'base\n');
      git(pair.peer, 'add', 'base.txt');
      gitCommit(pair.peer, 'base');
      git(pair.peer, 'checkout', '-q', '-b', 'feature');
      writeWork(pair.peer, 'feat.txt', 'feat\n');
      git(pair.peer, 'add', 'feat.txt');
      gitCommit(pair.peer, 'feat subject\n\nbody');
      git(pair.peer, 'checkout', '-q', 'main');
      git(pair.peer, 'cherry-pick', 'feature');

      const repo = await openRepository({ cwd: pair.ours });
      await repo.init();
      configGit(pair.ours);
      await writeFile(path.join(pair.ours, 'base.txt'), 'base\n');
      await repo.add(['base.txt']);
      await repo.commit({ message: 'base', author: AUTHOR });
      await repo.branch.create({ name: 'feature' });
      await repo.checkout({ rev: 'feature' });
      await writeFile(path.join(pair.ours, 'feat.txt'), 'feat\n');
      await repo.add(['feat.txt']);
      await repo.commit({ message: 'feat subject\n\nbody', author: AUTHOR });
      await repo.checkout({ rev: 'main' });

      // Act
      const result = await repo.cherryPick.run({ commits: ['feature'] });

      // Assert
      expect(result.kind).toBe('picked');
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
      const ours = commitShape(pair.ours);
      const peer = commitShape(pair.peer);
      expect(ours.author).toBe(peer.author);
      expect(ours.message).toBe(peer.message);
      expect(ours.parents).toBe(1);
      expect(peer.parents).toBe(1);
      await repo.dispose();
    });
  });

  describe('Given a tsgit-started range conflict, When git cherry-pick --continue runs', () => {
    it('Then git cherry-pick --continue finishes it (tsgit sequencer is git-readable)', async () => {
      // Arrange — git builds a conflicting range; tsgit starts the pick and stops
      const dir = pair.ours;
      buildConflictRange(dir);
      const repo = await openRepository({ cwd: dir });
      const stop = await repo.cherryPick.run({ commits: ['main..feature'] });
      expect(stop.kind).toBe('conflict');
      await repo.dispose();

      // Resolve, then hand the sequencer off to real git
      await writeFile(path.join(dir, 'f.txt'), 'l1\nBOTH\n');
      git(dir, 'add', 'f.txt');

      // Act
      runGit(['-C', dir, '-c', 'core.editor=true', 'cherry-pick', '--continue']);

      // Assert — git committed the resolved pick and finished the remaining one
      expect(headHasBlob(dir, 'g.txt')).toBe(true);
    });
  });

  describe('Given a git-started range conflict, When repo.cherryPick.continue runs', () => {
    it('Then repo.cherryPick.continue finishes it (tsgit reads git abbreviated todo)', async () => {
      // Arrange — git starts the range and stops on the first conflict
      const dir = pair.ours;
      buildConflictRange(dir);
      tryRunGit(['-C', dir, '-c', 'core.editor=true', 'cherry-pick', 'main..feature']);

      // Resolve, then hand the git-written sequencer off to tsgit
      await writeFile(path.join(dir, 'f.txt'), 'l1\nBOTH\n');
      git(dir, 'add', 'f.txt');
      const repo = await openRepository({ cwd: dir });

      // Act
      const done = await repo.cherryPick.continue();

      // Assert
      expect(done.kind).toBe('picked');
      expect(headHasBlob(dir, 'g.txt')).toBe(true);
      await repo.dispose();
    });
  });

  describe('Given a merge commit picked with no mainline, When cherry-pick is attempted', () => {
    it('Then both git and tsgit refuse', async () => {
      // Arrange
      const dir = pair.ours;
      const mergeId = buildMergeRepo(dir);
      const peerRefusal = tryRunGit(['-C', dir, 'cherry-pick', mergeId]);
      const repo = await openRepository({ cwd: dir });

      // Act
      let oursCode: string | undefined;
      try {
        await repo.cherryPick.run({ commits: [mergeId] });
      } catch (err) {
        oursCode = (err as { data?: { code?: string } }).data?.code;
      }

      // Assert
      expect(peerRefusal.ok).toBe(false);
      expect(oursCode).toBe('CHERRY_PICK_MERGE_NO_MAINLINE');
      await repo.dispose();
    });
  });

  describe('Given a range stopped at a merge commit that left no CHERRY_PICK_HEAD', () => {
    /** `main` picks `side`'s commit, then stops refusing the merge, in git and in tsgit alike. */
    const stopAtMergeInBothTools = async (): Promise<Repository> => {
      const mergeOfPeer = buildMergeRepo(pair.peer);
      const mergeOfOurs = buildMergeRepo(pair.ours);
      const peerRun = tryRunGit([
        ...['-C', pair.peer, '-c', 'core.editor=true', 'cherry-pick'],
        git(pair.peer, 'rev-parse', 'side').trim(),
        mergeOfPeer,
      ]);
      expect(peerRun.ok).toBe(false);
      const repo = await openRepository({ cwd: pair.ours });
      const oursRun = await repo.cherryPick
        .run({ commits: [git(pair.ours, 'rev-parse', 'side').trim(), mergeOfOurs] })
        .catch(errorDataCode);
      expect(oursRun).toBe('CHERRY_PICK_MERGE_NO_MAINLINE');
      return repo;
    };

    const stateOf = (dir: string) => ({
      subjects: git(dir, 'log', '--format=%s', '-3'),
      tree: git(dir, 'rev-parse', 'HEAD^{tree}').trim(),
      status: git(dir, 'status', '--porcelain'),
      sequencer: existsSync(path.join(dir, '.git', 'sequencer')),
    });

    describe('When both tools continue with a clean index', () => {
      it('Then both drop the merge, finish, and leave the same state', async () => {
        // Arrange
        const repo = await stopAtMergeInBothTools();
        const sut = repo.cherryPick;

        // Act
        const gitRun = tryRunGitWithExit([
          '-C',
          pair.peer,
          '-c',
          'core.editor=true',
          'cherry-pick',
          '--continue',
        ]);
        const result = await sut.continue();
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result).toMatchObject({ kind: 'picked', commits: [] });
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
        const sut = repo.cherryPick;

        // Act
        const gitRun = tryRunGitWithExit([
          '-C',
          pair.peer,
          '-c',
          'core.editor=true',
          'cherry-pick',
          '--continue',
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

  describe('Given a range cherry-pick aborted mid-sequence, When both tools abort', () => {
    it('Then tsgit and git write the same faithful `reset: moving to` reflog', async () => {
      // Arrange — identical moving range in both repos; run each to the conflict stop.
      // The seed is git-built + date-pinned on both, so the pre-sequence oid is shared.
      buildMovingConflictRange(pair.peer);
      buildMovingConflictRange(pair.ours);
      const pre = git(pair.peer, 'rev-parse', 'refs/heads/main').trim();
      expect(git(pair.ours, 'rev-parse', 'refs/heads/main').trim()).toBe(pre);
      tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'cherry-pick', 'main..feature']);
      const repo = await openRepository({ cwd: pair.ours });
      const stop = await repo.cherryPick.run({ commits: ['main..feature'] });
      expect(stop.kind).toBe('conflict');

      // Act — abort on both tools (first pick committed, so the branch moves back)
      runGit(['-C', pair.peer, 'cherry-pick', '--abort']);
      await repo.cherryPick.abort();
      await repo.dispose();

      // Assert — git's literal format (oracle) + byte-identical tsgit parity
      const peerReflog = topReflogSubject(pair.peer, 'refs/heads/main');
      expect(peerReflog).toBe(`reset: moving to ${pre}`);
      expect(topReflogSubject(pair.ours, 'refs/heads/main')).toBe(peerReflog);
    });
  });

  describe('Given a lone cherry-pick conflict aborted (no move), When both tools abort', () => {
    it('Then tsgit and git agree: branch reflog unchanged, HEAD records `reset: moving to`', async () => {
      // Arrange — pick the single conflicting commit (no prior pick, so the branch
      // never moves); the seed is git-built + date-pinned on both repos.
      buildConflictRange(pair.peer);
      buildConflictRange(pair.ours);
      const pre = git(pair.peer, 'rev-parse', 'refs/heads/main').trim();
      expect(git(pair.ours, 'rev-parse', 'refs/heads/main').trim()).toBe(pre);
      const conflicting = git(pair.peer, 'rev-parse', 'feature~1').trim();
      const branchTop = topReflogSubject(pair.peer, 'refs/heads/main');
      tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'cherry-pick', conflicting]);
      const repo = await openRepository({ cwd: pair.ours });
      const stop = await repo.cherryPick.run({ commits: [conflicting] });
      expect(stop.kind).toBe('conflict');

      // Act — abort on both tools; the branch stays at `pre` (no move)
      runGit(['-C', pair.peer, 'cherry-pick', '--abort']);
      await repo.cherryPick.abort();
      await repo.dispose();

      // Assert — git writes no branch entry on a no-move, but logs HEAD; tsgit matches
      expect(topReflogSubject(pair.peer, 'refs/heads/main')).toBe(branchTop);
      expect(topReflogSubject(pair.ours, 'refs/heads/main')).toBe(branchTop);
      expect(topReflogSubject(pair.peer, 'HEAD')).toBe(`reset: moving to ${pre}`);
      expect(topReflogSubject(pair.ours, 'HEAD')).toBe(topReflogSubject(pair.peer, 'HEAD'));
    });
  });

  describe('Given a staged change on an untouched path, When repo.cherryPick.run picks with noCommit', () => {
    it('Then tsgit matches git: the pick is staged next to the unrelated change', async () => {
      // Arrange
      runGit(['init', '-q', '-b', 'main', pair.peer]);
      configGit(pair.peer);
      writeWork(pair.peer, 'base.txt', 'base\n');
      git(pair.peer, 'add', 'base.txt');
      gitCommit(pair.peer, 'base');
      git(pair.peer, 'checkout', '-q', '-b', 'feature');
      writeWork(pair.peer, 'feat.txt', 'feat\n');
      git(pair.peer, 'add', 'feat.txt');
      gitCommit(pair.peer, 'feat');
      git(pair.peer, 'checkout', '-q', 'main');
      writeWork(pair.peer, 'other.txt', 'staged\n');
      git(pair.peer, 'add', 'other.txt');
      git(pair.peer, 'cherry-pick', '-n', 'feature');

      const repo = await openRepository({ cwd: pair.ours });
      await repo.init();
      configGit(pair.ours);
      await writeFile(path.join(pair.ours, 'base.txt'), 'base\n');
      await repo.add(['base.txt']);
      await repo.commit({ message: 'base', author: AUTHOR });
      await repo.branch.create({ name: 'feature' });
      await repo.checkout({ rev: 'feature' });
      await writeFile(path.join(pair.ours, 'feat.txt'), 'feat\n');
      await repo.add(['feat.txt']);
      await repo.commit({ message: 'feat', author: AUTHOR });
      await repo.checkout({ rev: 'main' });
      await writeFile(path.join(pair.ours, 'other.txt'), 'staged\n');
      await repo.add(['other.txt']);

      // Act
      const result = await repo.cherryPick.run({ commits: ['feature'], noCommit: true });

      // Assert
      expect(result.kind).toBe('no-commit');
      expect(git(pair.ours, 'ls-files', '-s')).toBe(git(pair.peer, 'ls-files', '-s'));
      await repo.dispose();
    });
  });
});

// ── git-CLI scenario builders ───────────────────────────────────────────────

/** `main` + a `feature` branch whose first commit conflicts on f.txt; HEAD left on main. */
function buildConflictRange(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'f.txt', 'l1\nl2\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  writeWork(dir, 'f.txt', 'l1\nFEAT\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'c1 change');
  writeWork(dir, 'g.txt', 'g\n');
  git(dir, 'add', 'g.txt');
  gitCommit(dir, 'c2 add g');
  git(dir, 'checkout', '-q', 'main');
  writeWork(dir, 'f.txt', 'l1\nMAIN\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'main change');
}

/**
 * `main` + a `feature` branch whose first commit (a new file) picks cleanly and
 * whose second conflicts on f.txt; HEAD left on main. `main..feature` therefore
 * commits the clean pick (moving the branch) before stopping on the conflict —
 * so an abort genuinely resets the branch backward, exercising the reflog write.
 */
function buildMovingConflictRange(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'f.txt', 'base\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  writeWork(dir, 'g.txt', 'g\n');
  git(dir, 'add', 'g.txt');
  gitCommit(dir, 'clean add g');
  writeWork(dir, 'f.txt', 'FEAT\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'conflict f');
  git(dir, 'checkout', '-q', 'main');
  writeWork(dir, 'f.txt', 'MAIN\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'main diverge');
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

describe.skipIf(!GIT_AVAILABLE)(
  'cherry-pick interop — occupant where the pick writes',
  { timeout: 60_000 },
  () => {
    let pair: PeerPair;
    let repo: Repository | undefined;

    beforeEach(async () => {
      pair = await makePeerPair('cherry-pick-occupant');
      initBothRepos(pair.peer, pair.ours);
      repo = undefined;
    });

    afterEach(async () => {
      await repo?.dispose();
      await pair.dispose();
    });

    const runTsgitPick = (target: Repository): Promise<Outcome> =>
      tsgitOutcomeOf(() => target.cherryPick.run({ commits: ['t'] }), 'WORKING_TREE_DIRTY');

    describe.each(MERGE_FAMILY_ROWS.filter((row) => row.commands.includes('cherry-pick')))(
      'Given the $id occupant',
      (row) => {
        describe('When both tools run cherry-pick t', () => {
          it('Then the outcome, work tree and index match git', async () => {
            // Arrange
            for (const dir of [pair.peer, pair.ours]) {
              buildHistory(dir, row.due, row.tracked);
              row.occupant(dir);
            }
            repo = await openRepository({ cwd: pair.ours });

            // Act
            const expected = runGitOutcome(pair.peer, ['cherry-pick', 't'], 128);
            const result = await runTsgitPick(repo);

            // Assert
            expect(expected).toEqual(row.git);
            expect(result).toEqual(expected);
            expect(listing(pair.ours)).toEqual(listing(pair.peer));
            expect(indexState(pair.ours)).toEqual(indexState(pair.peer));
          });
        });
      },
    );
  },
);

// ── mode-only sides and held paths, against twin histories ──────────────────

const pickTwins = async ({ peer, ours }: PeerPair): Promise<TwinRuns> => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, 'cherry-pick', 'side']);
  const repo = await openRepository({ cwd: ours });
  const outcome = await repo.cherryPick
    .run({ commits: ['side'] })
    .then((result) => result.kind, errorDataCode);
  await repo.dispose();
  return { exitCode, stderr, outcome };
};

const abortPickTwins = async ({ peer, ours }: PeerPair): Promise<number> => {
  const { exitCode } = tryRunGitWithExit(['-C', peer, 'cherry-pick', '--abort']);
  const repo = await openRepository({ cwd: ours });
  await repo.cherryPick.abort();
  await repo.dispose();
  return exitCode;
};

/** The stop state without the commit ids, which carry the committer's clock. */
const pickState = (dir: string) => {
  const { head: _head, stopped: _stopped, ...rest } = twinState(dir);
  return {
    ...rest,
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    pickHead: existsSync(path.join(dir, '.git', 'CHERRY_PICK_HEAD')),
  };
};

describe.skipIf(!GIT_AVAILABLE)('cherry-pick interop — a side that changes the mode only', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('cherry-pick-mode-only');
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

    describe.each(modeOnlySides('they'))('When $who', (sides) => {
      it('Then both tools keep the new content as an executable and run no driver', async () => {
        // Arrange
        await buildTwins(pair, modeOnlyHistory(sides, texts, attributes), [
          ...IDENTITY_CONFIG,
          ['merge.custom.driver', MARKING_DRIVER],
        ]);
        const sut = pickTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject(
          sides.settled ? { exitCode: 1, outcome: 'empty' } : { exitCode: 0, outcome: 'picked' },
        );
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
        expect(onDisk(pair.peer, 'ran.txt')).toBeUndefined();
        expect(pickState(pair.ours)).toEqual(pickState(pair.peer));
      });
    });
  });

  describe.each([
    { who: 'we hold the plain file', us: ['plain', 'B'], them: ['exec', 'A'], mode: '100644' },
    { who: 'we hold the executable', us: ['exec', 'B'], them: ['plain', 'A'], mode: '100755' },
    { who: 'we hold the other blob', us: ['plain', 'A'], them: ['exec', 'B'], mode: '100644' },
    {
      who: 'we hold the other executable',
      us: ['exec', 'A'],
      them: ['plain', 'B'],
      mode: '100755',
    },
  ] as const)('Given a symlink turned into a file by both and $who', ({ us, them, mode }) => {
    describe('When both tools pick', () => {
      it('Then both stop on the conflict with the other blob at our mode and no marker', async () => {
        // Arrange
        const texts = { A: 'A', B: 'B\n' };
        await buildTwins(
          pair,
          withRest(
            { f: ['link', 'A'] },
            { f: [us[0], texts[us[1]]] },
            { f: [them[0], texts[them[1]]] },
          ),
          IDENTITY_CONFIG,
        );
        const sut = pickTwins;

        // Act
        const result = await sut(pair);

        // Assert
        const blob = runGit(['-C', pair.peer, 'hash-object', '--stdin'], {
          input: 'B\n',
        }).trim();
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe('123');
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(`${mode} blob ${blob}\tf\n`);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX && mode === '100755' ? 'exec' : 'plain'} B\n`);
        expect(pickState(pair.ours)).toEqual(pickState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('cherry-pick interop — local changes to a conflicted file', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('cherry-pick-held');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const SHAPES: ReadonlyArray<HeldShape> = [
    { ...MODE_CLASH, changes: [EDITED, DELETED] },
    { ...BINARY_CLASH, changes: [EDITED, DELETED] },
    { ...MODIFY_DELETE, changes: [EDITED, DELETED] },
    { ...SYMLINK_CLASH, changes: [RETARGETED, DELETED] },
    { ...SYMLINK_OVER_FILE, changes: [RETARGETED, DELETED] },
  ];

  describe.each(heldChanges(SHAPES))('Given $label and our file $state', (row) => {
    describe('When both tools pick', () => {
      it('Then both stop on the conflict and leave the file as it stands', async () => {
        // Arrange
        await buildTwins(pair, row.history, IDENTITY_CONFIG);
        row.apply(pair, 'f');
        const sut = pickTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe(row.stages);
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(row.expected);
        expect(pickState(pair.ours)).toEqual(pickState(pair.peer));
      });
    });
  });

  describe.each(heldUnread(SHAPES))('Given $label and our blob is missing', (row) => {
    describe('When both tools pick', () => {
      it('Then both stop on the conflict without reading it', async () => {
        // Arrange
        await buildTwins(pair, row.history, IDENTITY_CONFIG);
        forgetBlob(pair, row.blob);
        const sut = pickTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe(row.stages);
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(row.file);
        expect(pickState(pair.ours)).toEqual(pickState(pair.peer));
      });
    });
  });

  describe.each([
    { ...MODE_CLASH, file: 'plain A\n' },
    { ...BINARY_CLASH, file: 'plain o\0' },
    { ...MODIFY_DELETE, file: 'plain B\n' },
  ])('Given $label and the pick kept our edited file', ({ history, file }) => {
    describe('When both tools abort the pick', () => {
      it('Then both put the committed file back and the edit is lost', async () => {
        // Arrange
        await buildTwins(pair, history, IDENTITY_CONFIG);
        EDITED.apply(pair, 'f');
        const { outcome } = await pickTwins(pair);
        const sut = abortPickTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect([outcome, result]).toEqual(['conflict', 0]);
        expect(onDisk(pair.peer, 'f')).toBe(file);
        for (const dir of [pair.peer, pair.ours]) {
          expect(runGit(['-C', dir, 'status', '--porcelain'])).toBe('');
        }
        expect(pickState(pair.ours)).toEqual(pickState(pair.peer));
      });
    });
  });
});

// ── the order git's sequencer refuses its merge config in ───────────────────

const BOGUS = 'bogus';

/** Two malformed keys; git's `merge_recursive_config` reaches `refused` before `ignored` (which git may not even refuse). */
const REFUSAL_ORDER = [
  { refused: 'merge.renames', code: 'CONFIG_BAD_BOOLEAN_VALUE', ignored: 'diff.algorithm' },
  { refused: 'merge.renormalize', code: 'CONFIG_BAD_BOOLEAN_VALUE', ignored: 'diff.algorithm' },
  { refused: 'merge.renormalize', code: 'CONFIG_BAD_BOOLEAN_VALUE', ignored: 'merge.renames' },
  { refused: 'merge.renamelimit', code: 'CONFIG_BAD_NUMERIC_VALUE', ignored: 'merge.renormalize' },
  { refused: 'diff.algorithm', code: 'CONFIG_UNKNOWN_VALUE', ignored: 'merge.directoryRenames' },
] as const;

const SIDES_HISTORY = withRest({}, { h: ['plain', 'h\n'] }, { g: ['plain', 'g\n'] });

const refusalOf = (error: unknown) => {
  const { code, key, value } = (error as TsgitError).data as unknown as Record<string, unknown>;
  return { code, key, value };
};

describe.skipIf(!GIT_AVAILABLE)(
  'cherry-pick interop — the order the merge config is read in',
  () => {
    let pair: PeerPair;

    beforeEach(async () => {
      pair = await makePeerPair('cherry-pick-config-order');
    });

    afterEach(async () => {
      await pair.dispose();
    });

    describe.each(REFUSAL_ORDER)(
      'Given $refused and $ignored both malformed',
      ({ refused, code, ignored }) => {
        const twinConfig = [...IDENTITY_CONFIG, [ignored, BOGUS], [refused, BOGUS]] as const;

        describe('When both tools cherry-pick', () => {
          it('Then both refuse the key git reads first', async () => {
            // Arrange
            await buildTwins(pair, SIDES_HISTORY, twinConfig);
            const sut = await openRepository({ cwd: pair.ours });

            // Act
            const peer = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', 'side']);
            const error = await sut.cherryPick.run({ commits: ['side'] }).then(
              () => undefined,
              (e: unknown) => e,
            );
            await sut.dispose();

            // Assert
            expect(peer.exitCode).not.toBe(0);
            expect(peer.stderr).toContain(`'${refused}'`);
            expect(refusalOf(error)).toEqual({ code, key: refused, value: BOGUS });
          });
        });
      },
    );

    describe('Given merge.renames and diff.algorithm both malformed', () => {
      describe('When both tools apply a stash', () => {
        it('Then both refuse merge.renames', async () => {
          // Arrange
          await buildTwins(pair, SIDES_HISTORY, [
            ...IDENTITY_CONFIG,
            ['diff.algorithm', BOGUS],
            ['merge.renames', BOGUS],
          ]);
          stashTheSide(pair.peer);
          stashTheSide(pair.ours);
          const sut = await openRepository({ cwd: pair.ours });

          // Act
          const peer = tryRunGitWithExit(['-C', pair.peer, 'stash', 'apply']);
          const error = await sut.stash.apply().then(
            () => undefined,
            (e: unknown) => e,
          );
          await sut.dispose();

          // Assert
          expect(peer.exitCode).not.toBe(0);
          expect(peer.stderr).toContain("'merge.renames'");
          expect(refusalOf(error)).toEqual({
            code: 'CONFIG_BAD_BOOLEAN_VALUE',
            key: 'merge.renames',
            value: BOGUS,
          });
        });
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE)('cherry-pick interop — a later pick that fails to run', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('cherry-pick-later-failure');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  /** `c1` edits `f`, `c2` edits `g`; a branch back at the base then holds an unstaged edit of `g`. */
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
    git(peer, 'checkout', '-q', '-b', 'target', 'HEAD~2');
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
      pickHead: existsSync(path.join(dir, '.git', 'CHERRY_PICK_HEAD')),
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

  const bothPick = async (): Promise<{ gitExit: number; outcome: string | undefined }> => {
    const commits = await buildOverwriteTwins();
    const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', ...commits]);
    const repo = await openRepository({ cwd: pair.ours });
    const outcome = await repo.cherryPick.run({ commits }).then(
      () => undefined,
      (error: unknown) => errorDataCode(error),
    );
    await repo.dispose();
    return { gitExit: gitRun.exitCode, outcome };
  };

  describe('Given an unstaged edit the second pick would overwrite, When both tools pick both commits', () => {
    it('Then both stop with the sequencer rescheduled on the second pick', async () => {
      // Arrange
      const sut = bothPick;

      // Act
      const result = await sut();

      // Assert
      expect(result).toEqual({ gitExit: 128, outcome: 'WORKING_TREE_DIRTY' });
      expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
      expect(Object.keys(stopOf(pair.peer).files ?? {})).toEqual(['abort-safety', 'head', 'todo']);
      expect(stopOf(pair.peer).pickHead).toBe(false);
    });

    it('Then --abort restores the original HEAD in both', async () => {
      // Arrange
      await bothPick();
      const sut = await openRepository({ cwd: pair.ours });

      // Act
      const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', '--abort']);
      await sut.cherryPick.abort();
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

const FOLLOWERS = [
  { name: 'continue', run: (ns: Repository['cherryPick']) => ns.continue() },
  { name: 'abort', run: (ns: Repository['cherryPick']) => ns.abort() },
  { name: 'skip', run: (ns: Repository['cherryPick']) => ns.skip() },
] as const;

const expectNoOperation = async (run: () => Promise<unknown>): Promise<void> => {
  try {
    await run();
    expect.unreachable('git refuses: no cherry-pick or revert in progress');
  } catch (error) {
    expect(error).toBeInstanceOf(TsgitError);
    if (error instanceof TsgitError)
      expect(error.data).toMatchObject({
        code: 'NO_OPERATION_IN_PROGRESS',
        operation: 'cherry-pick',
      });
  }
};

const ABBREV_SETTINGS = ['12', '4', 'no'] as const;

const expectDirtyContinue = async (repo: Repository): Promise<void> => {
  try {
    await repo.cherryPick.continue();
    expect.unreachable('git refuses: the index holds changes beyond the pick');
  } catch (error) {
    expect(error).toBeInstanceOf(TsgitError);
    if (error instanceof TsgitError)
      expect(error.data).toMatchObject({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['c', 'n'],
        untracked: [],
      });
  }
};

type GitStep = ReadonlyArray<string> | ((dir: string) => void);

/** Runs argv steps through git and file-writing steps in place, in order. */
const runSteps = (dir: string, steps: ReadonlyArray<GitStep>): void => {
  for (const step of steps) {
    if (typeof step === 'function') step(dir);
    else runGitSteps(dir, [step]);
  }
};

const writeIn =
  (file: string, text: string) =>
  (dir: string): void =>
    writeFileSync(path.join(dir, file), text);

const HAND_DRAFT = 'hand\n\n# comment\n';
const handDraftSteps = (): ReadonlyArray<GitStep> => [
  writeIn('.git/MERGE_MSG', HAND_DRAFT),
  writeIn('z', 'z\n'),
  ['add', 'z'],
];
const writeHandDraft = async (repo: Repository, dir: string): Promise<void> => {
  writeIn('.git/MERGE_MSG', HAND_DRAFT)(dir);
  writeIn('z', 'z\n')(dir);
  await repo.add(['z']);
};
const squashSteps = (): ReadonlyArray<GitStep> => [
  ['merge', '--squash', 'x'],
  writeIn('c', 'r\n'),
  ['add', 'c'],
];
const squashConflict = async (repo: Repository, dir: string): Promise<void> => {
  await repo.merge.run({ rev: 'x', squash: true });
  writeIn('c', 'r\n')(dir);
  await repo.add(['c']);
};

describe.skipIf(!GIT_AVAILABLE)('no-commit state interop', { timeout: 60_000 }, () => {
  let root: string;
  let seed: string;

  beforeAll(() => {
    root = makeScratchRoot('no-commit-pick');
    seed = buildNoCommitSeed(root);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const ROWS = [
    {
      label: 'cp1-commit-message',
      title: 'a pick that did not commit, then a commit with a message',
      git: [
        ['cherry-pick', '-n', 'u3'],
        ['commit', '-qm', 'given'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3'], noCommit: true });
        await repo.commit({ message: 'given' });
      },
    },
    {
      label: 'cp1-commit',
      title: 'a pick that did not commit, then a commit taking the draft',
      git: [
        ['cherry-pick', '-n', 'u3'],
        ['commit', '-q'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3'], noCommit: true });
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'cpN-commit',
      title: 'a no-commit sequence, then a commit taking the draft',
      git: [
        ['cherry-pick', '-n', 'u3', 'u4'],
        ['commit', '-q'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3', 'u4'], noCommit: true });
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'cpX-commit',
      title: 'a conflicted no-commit pick, resolved, then a commit taking the draft',
      git: [
        ['cherry-pick', '-n', 'x'],
        ['add', 'c'],
        ['commit', '-q'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['x'], noCommit: true });
        await repo.add(['c']);
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'hand-draft',
      title: 'a hand-written MERGE_MSG, then a commit taking the draft',
      git: [...handDraftSteps(), ['commit', '-q']],
      ours: async (repo: Repository, dir: string) => {
        await writeHandDraft(repo, dir);
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'hand-given',
      title: 'a hand-written MERGE_MSG, then a commit with a message',
      git: [...handDraftSteps(), ['commit', '-qm', 'given']],
      ours: async (repo: Repository, dir: string) => {
        await writeHandDraft(repo, dir);
        await repo.commit({ message: 'given' });
      },
    },
    {
      label: 'squash-draft',
      title: 'a conflicted squash, resolved, then a commit taking the drafts',
      git: [...squashSteps(), ['commit', '-q']],
      ours: async (repo: Repository, dir: string) => {
        await squashConflict(repo, dir);
        await repo.commit({ message: '' });
      },
    },
    {
      label: 'squash-given',
      title: 'a conflicted squash, resolved, then a commit with a message',
      git: [...squashSteps(), ['commit', '-qm', 'given']],
      ours: async (repo: Repository, dir: string) => {
        await squashConflict(repo, dir);
        await repo.commit({ message: 'given' });
      },
    },
    {
      label: 'cp2-origin-resume',
      title: 'a refused -x sequence, its entry restored, then continued',
      git: [
        ['cherry-pick', '-n', 'x'],
        ['cherry-pick', '-n', '-x', 'u3', 'u4'],
        ['checkout', 'HEAD', '--', 'c'],
        ['cherry-pick', '--continue'],
      ],
      ours: async (repo: Repository, dir: string) => {
        runGitSteps(dir, [['cherry-pick', '-n', 'x']]);
        try {
          await repo.cherryPick.run({ commits: ['u3', 'u4'], noCommit: true, recordOrigin: true });
          expect.unreachable('the unmerged index refuses the run');
        } catch (error) {
          expect(error).toBeInstanceOf(TsgitError);
          if (error instanceof TsgitError)
            expect(error.data).toMatchObject({
              code: 'WORKING_TREE_DIRTY',
              localChanges: ['c'],
              untracked: [],
            });
        }
        runGitSteps(dir, [['checkout', 'HEAD', '--', 'c']]);
        const resumed = await repo.cherryPick.continue();
        expect(resumed.kind).toBe('no-commit');
      },
    },
    {
      label: 'cpNX-abort',
      title: 'a stopped no-commit sequence, aborted',
      git: [
        ['cherry-pick', '-n', 'u3', 'x', 'u4'],
        ['cherry-pick', '--abort'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        const stopped = await repo.cherryPick.run({ commits: ['u3', 'x', 'u4'], noCommit: true });
        expect(stopped.kind).toBe('conflict');
        await repo.cherryPick.abort();
      },
    },
    {
      label: 'cpNX-skip',
      title: 'a stopped no-commit sequence, skipped',
      git: [
        ['cherry-pick', '-n', 'u3', 'x', 'u4'],
        ['cherry-pick', '--skip'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        const stopped = await repo.cherryPick.run({ commits: ['u3', 'x', 'u4'], noCommit: true });
        expect(stopped.kind).toBe('conflict');
        const skipped = await repo.cherryPick.skip();
        expect(skipped.kind).toBe('no-commit');
      },
    },
    {
      label: 'cp1',
      title: 'a clean no-commit pick',
      git: [['cherry-pick', '-n', 'u3']],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3'], noCommit: true });
      },
    },
    {
      label: 'cp1x',
      title: 'a clean no-commit pick that records its origin',
      git: [['cherry-pick', '-n', '-x', 'u3']],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3'], noCommit: true, recordOrigin: true });
      },
    },
    ...FOLLOWERS.map((follower) => ({
      label: `cp1-${follower.name}`,
      title: `a clean no-commit pick, then --${follower.name}`,
      git: [
        ['cherry-pick', '-n', 'u3'],
        ['cherry-pick', `--${follower.name}`],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3'], noCommit: true });
        await expectNoOperation(() => follower.run(repo.cherryPick));
      },
    })),
    {
      label: 'cpN',
      title: 'a clean no-commit sequence',
      git: [['cherry-pick', '-n', 'u3', 'u4']],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3', 'u4'], noCommit: true });
      },
    },
    ...FOLLOWERS.filter((follower) => follower.name !== 'skip').map((follower) => ({
      label: `cpN-${follower.name}`,
      title: `a clean no-commit sequence, then --${follower.name}`,
      git: [
        ['cherry-pick', '-n', 'u3', 'u4'],
        ['cherry-pick', `--${follower.name}`],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3', 'u4'], noCommit: true });
        await expectNoOperation(() => follower.run(repo.cherryPick));
      },
    })),
    {
      label: 'cpX',
      title: 'a conflicted no-commit pick',
      git: [['cherry-pick', '-n', 'x']],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['x'], noCommit: true });
      },
    },
    ...FOLLOWERS.map((follower) => ({
      label: `cpX-${follower.name}`,
      title: `a conflicted no-commit pick, resolved, then --${follower.name}`,
      git: [
        ['cherry-pick', '-n', 'x'],
        ...(follower.name === 'continue' ? [['add', 'c']] : []),
        ['cherry-pick', `--${follower.name}`],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['x'], noCommit: true });
        if (follower.name === 'continue') await repo.add(['c']);
        await expectNoOperation(() => follower.run(repo.cherryPick));
      },
    })),
    {
      label: 'cpNX',
      title: 'a no-commit sequence stopped on its second pick',
      git: [['cherry-pick', '-n', 'u3', 'x', 'u4']],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3', 'x', 'u4'], noCommit: true });
      },
    },
    {
      label: 'cpNX-cont',
      title: 'a stopped no-commit sequence, resolved, then --continue refused',
      git: [
        ['cherry-pick', '-n', 'u3', 'x', 'u4'],
        ['add', 'c'],
        ['cherry-pick', '--continue'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3', 'x', 'u4'], noCommit: true });
        await repo.add(['c']);
        await expectDirtyContinue(repo);
      },
    },
    {
      label: 'cpNXx',
      title: 'a no-commit sequence recording its origin, stopped on its second pick',
      git: [['cherry-pick', '-n', '-x', 'u3', 'x', 'u4']],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({
          commits: ['u3', 'x', 'u4'],
          noCommit: true,
          recordOrigin: true,
        });
      },
    },
    {
      label: 'cpNXx-cont',
      title: 'a stopped origin-recording sequence, resolved, then --continue refused',
      git: [
        ['cherry-pick', '-n', '-x', 'u3', 'x', 'u4'],
        ['add', 'c'],
        ['cherry-pick', '--continue'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({
          commits: ['u3', 'x', 'u4'],
          noCommit: true,
          recordOrigin: true,
        });
        await repo.add(['c']);
        await expectDirtyContinue(repo);
      },
    },
    {
      label: 'cpNX-commit',
      title: 'a stopped no-commit sequence, resolved, then a commit taking the draft',
      git: [
        ['cherry-pick', '-n', 'u3', 'x', 'u4'],
        ['add', 'c'],
        ['commit', '-q'],
      ],
      ours: async (repo: Repository, _dir: string) => {
        await repo.cherryPick.run({ commits: ['u3', 'x', 'u4'], noCommit: true });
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
        runSteps(twins.git, row.git);
        const repo = await openRepository({ cwd: twins.ours });
        const sut = () => withFixedClock(() => row.ours(repo, twins.ours));

        // Act
        await sut();
        await repo.dispose();

        // Assert
        expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
      });
    });
  });

  describe.each(ABBREV_SETTINGS)('Given core.abbrev = %s and a sequence that stops', (setting) => {
    describe('When both tools pick x then u3', () => {
      it("Then the sequencer todo holds git's abbreviations", async () => {
        // Arrange
        const twins = copyTwins(seed, root, `abbrev-${setting}`);
        runGitSteps(twins.git, [
          ['config', 'core.abbrev', setting],
          ['cherry-pick', 'x', 'u3'],
        ]);
        runGitSteps(twins.ours, [['config', 'core.abbrev', setting]]);
        const repo = await openRepository({ cwd: twins.ours });

        // Act
        const stopped = await withFixedClock(() => repo.cherryPick.run({ commits: ['x', 'u3'] }));
        await repo.dispose();
        const result = noCommitState(twins.ours).state['sequencer/todo'];

        // Assert
        expect(stopped.kind).toBe('conflict');
        expect(result).toBe(noCommitState(twins.git).state['sequencer/todo']);
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('cherry-pick and revert abbreviate before the first pick', () => {
  const ROW_TIMEOUT = 60_000;
  const ENV = {
    ...runGitEnvWithoutGlobalConfig(),
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
    GIT_EDITOR: 'true',
  };
  const LINES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  const BASE_FILES = { k: `${LINES.join('\n')}\n`, f: 'base\n', g: 'base\n' };
  /** `k` with line 1 as `first` and line 9 as `last`. */
  const kOf = (first: string, last: string): string =>
    `${[first, ...LINES.slice(1, 8), last].join('\n')}\n`;

  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('pick-abbrev');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  const inBoth = (action: (dir: string) => void): void => {
    action(pair.peer);
    action(pair.ours);
  };

  const commitTagged = (dir: string, files: Record<string, string>, tag: string): void => {
    for (const [rel, content] of Object.entries(files)) writeWork(dir, rel, content);
    git(dir, 'add', ...Object.keys(files));
    gitCommit(dir, tag);
    git(dir, 'tag', tag);
  };

  const initRepo = (dir: string): void => {
    runGit(['init', '-q', '-b', 'main', dir]);
    configGit(dir);
    git(dir, 'config', 'core.abbrev', '4');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'merge.conflictStyle', 'merge');
    commitTagged(dir, BASE_FILES, 'base');
  };

  interface History {
    /** Commits `z` (changes `g`), `y1` (line 1 of `k`), `y2` (changes `f`) and, with a tail, `y3`. */
    readonly build: (dir: string) => void;
    /** What the clean step on `k` writes, once main's last line is `last`. */
    readonly merged: (last: string) => string;
    readonly advance: (dir: string, last: string) => void;
  }

  interface Shape {
    readonly leading?: 'z';
    readonly tail?: 'y3';
  }

  /** Picks replay `topic` onto a main that changed `f`, `g` and line 9 of `k`. */
  const picking = ({ leading, tail }: Shape): History => ({
    build: (dir) => {
      initRepo(dir);
      git(dir, 'checkout', '-q', '-b', 'topic');
      if (leading !== undefined) commitTagged(dir, { g: 'TOPIC\n' }, leading);
      commitTagged(dir, { k: kOf('one', '9') }, 'y1');
      commitTagged(dir, { f: 'TOPIC\n' }, 'y2');
      if (tail !== undefined) commitTagged(dir, { h: 'h\n' }, tail);
      git(dir, 'checkout', '-q', 'main');
    },
    merged: (last) => kOf('one', last),
    advance: (dir, last) =>
      commitTagged(dir, { k: kOf('1', last), f: 'MAIN\n', g: 'MAIN\n' }, 'm1'),
  });

  /** Reverts undo commits of main that a later commit partly overwrote. */
  const reverting: History = {
    build: (dir) => {
      initRepo(dir);
      commitTagged(dir, { g: 'TOPIC\n' }, 'z');
      commitTagged(dir, { f: 'TOPIC\n' }, 'y2');
      commitTagged(dir, { k: kOf('one', '9') }, 'y1');
    },
    merged: (last) => kOf('1', last),
    advance: (dir, last) =>
      commitTagged(dir, { k: kOf('one', last), f: 'MAIN\n', g: 'MAIN\n' }, 'm1'),
  };

  /** Both repositories, with main chosen so that the merged `k` shares 4 digits with `rivalled`. */
  const seedColliding = (history: History, rivalled: string): string => {
    inBoth(history.build);
    const prefix = oidAt(pair.peer, rivalled).slice(0, 4);
    const rival = findObjectWithPrefix(prefix, (counter) => ({
      type: 'blob',
      body: history.merged(`v${counter}`),
    }));
    inBoth((dir) => history.advance(dir, rival.body.split('\n')[8] ?? ''));
    return runGit(['hash-object', '--stdin'], { input: rival.body }).trim();
  };

  const oidAt = (dir: string, rev: string): string => git(dir, 'rev-parse', rev).trim();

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
    todo: readGitDir(dir, 'sequencer/todo'),
    head: readGitDir(dir, 'sequencer/head'),
  });

  const labelLength = (dir: string): number =>
    /^>>>>>>> (?:parent of )?([0-9a-f]+) /m.exec(readFileSync(path.join(dir, 'f'), 'utf8'))?.[1]
      ?.length ?? 0;

  const expectSameStop = (): void => {
    expect(labelLength(pair.peer)).toBe(4);
    expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
  };

  const withRepo = async <T>(act: (repo: Repository) => Promise<T>): Promise<T> => {
    const repo = await openRepository({ cwd: pair.ours });
    try {
      return await withFixedClock(() => act(repo));
    } finally {
      await repo.dispose();
    }
  };

  type Step = (repo: Repository) => Promise<{ readonly kind: string }>;

  const FRESH_RUNS: ReadonlyArray<{
    readonly title: string;
    readonly history: History;
    readonly rivalled: string;
    readonly args: ReadonlyArray<string>;
    readonly run: Step;
  }> = [
    {
      title: "the last pick's id",
      history: picking({}),
      rivalled: 'y2',
      args: ['cherry-pick', 'y1', 'y2'],
      run: (repo: Repository) => repo.cherryPick.run({ commits: ['y1', 'y2'] }),
    },
    {
      title: "a middle pick's id",
      history: picking({ tail: 'y3' }),
      rivalled: 'y2',
      args: ['cherry-pick', 'y1', 'y2', 'y3'],
      run: (repo: Repository) => repo.cherryPick.run({ commits: ['y1', 'y2', 'y3'] }),
    },
    {
      title: 'the id of a pick of a range',
      history: picking({ tail: 'y3' }),
      rivalled: 'y2',
      args: ['cherry-pick', 'main..topic'],
      run: (repo: Repository) => repo.cherryPick.run({ commits: ['main..topic'] }),
    },
    {
      title: "the last pick's id under --no-commit",
      history: picking({}),
      rivalled: 'y2',
      args: ['cherry-pick', '-n', 'y1', 'y2'],
      run: (repo: Repository) => repo.cherryPick.run({ commits: ['y1', 'y2'], noCommit: true }),
    },
    {
      title: "the last revert's id",
      history: reverting,
      rivalled: 'y2',
      args: ['revert', '--no-edit', 'y1', 'y2'],
      run: (repo: Repository) => repo.revert.run({ commits: ['y1', 'y2'] }),
    },
  ];

  describe.each(FRESH_RUNS)(
    "Given core.abbrev=4 and the first step's merged blob sharing 4 digits with $title",
    ({ history, rivalled, args, run }) => {
      describe('When both tools run the sequence', () => {
        it(
          'Then both label the stop with the 4 characters read before the first step',
          async () => {
            // Arrange
            const rivalId = seedColliding(history, rivalled);
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', pair.peer, ...args], { env: ENV });
            const result = await sut(run);

            // Assert
            expect(result.kind).toBe('conflict');
            expectRivalInBoth(rivalId, rivalled);
            expectSameStop();
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  interface StoppedRun {
    readonly label: string;
    readonly command: string;
    readonly flags: ReadonlyArray<string>;
    readonly history: History;
    readonly start: Step;
    readonly '--continue': Step;
    readonly '--skip': Step;
  }

  const PICKED_THREE = ['z', 'y1', 'y2'];
  const PICK_RUN: StoppedRun = {
    label: 'cherry-pick',
    command: 'cherry-pick',
    flags: [],
    history: picking({ leading: 'z' }),
    start: (repo: Repository) => repo.cherryPick.run({ commits: PICKED_THREE }),
    '--continue': (repo: Repository) => repo.cherryPick.continue(),
    '--skip': (repo: Repository) => repo.cherryPick.skip(),
  };
  const REVERT_RUN: StoppedRun = {
    label: 'revert',
    command: 'revert',
    flags: ['--no-edit'],
    history: reverting,
    start: (repo: Repository) => repo.revert.run({ commits: PICKED_THREE }),
    '--continue': (repo: Repository) => repo.revert.continue(),
    '--skip': (repo: Repository) => repo.revert.skip(),
  };
  const NO_COMMIT_PICK_RUN: StoppedRun = {
    ...PICK_RUN,
    label: 'cherry-pick --no-commit',
    flags: ['-n'],
    start: (repo: Repository) => repo.cherryPick.run({ commits: PICKED_THREE, noCommit: true }),
  };
  const NO_COMMIT_REVERT_RUN: StoppedRun = {
    ...REVERT_RUN,
    label: 'revert --no-commit',
    flags: ['-n'],
    start: (repo: Repository) => repo.revert.run({ commits: PICKED_THREE, noCommit: true }),
  };

  /** Both tools run the sequence, which stops on its first step. */
  const startBoth = async ({ command, flags, start }: StoppedRun): Promise<void> => {
    tryRunGitWithExit(['-C', pair.peer, command, ...flags, ...PICKED_THREE], { env: ENV });
    await withRepo(start);
  };

  const resolveInBoth = (): void =>
    inBoth((dir) => {
      writeWork(dir, 'g', 'resolved\n');
      git(dir, 'add', 'g');
    });

  // git refuses to continue a no-commit cherry-pick over its own staged resolution.
  const RESUMED_RUNS = [
    { step: '--continue', run: PICK_RUN },
    { step: '--continue', run: REVERT_RUN },
    { step: '--continue', run: NO_COMMIT_REVERT_RUN },
    { step: '--skip', run: PICK_RUN },
    { step: '--skip', run: REVERT_RUN },
    { step: '--skip', run: NO_COMMIT_PICK_RUN },
    { step: '--skip', run: NO_COMMIT_REVERT_RUN },
  ] as const;

  describe.each(RESUMED_RUNS)(
    "Given a $run.label stopped with two steps left, the first one's blob sharing 4 digits with the second",
    ({ step, run }) => {
      describe(`When both tools run ${run.command} ${step}`, () => {
        it(
          'Then both label the stop with the 4 characters read before either step',
          async () => {
            // Arrange
            const rivalId = seedColliding(run.history, 'y2');
            await startBoth(run);
            if (step === '--continue') resolveInBoth();
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', pair.peer, run.command, step], { env: ENV });
            const result = await sut(run[step]);

            // Assert
            expect(result.kind).toBe('conflict');
            expectRivalInBoth(rivalId, 'y2');
            expectSameStop();
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  const COMMITTING_RESUMES = [
    { step: '--continue', run: PICK_RUN },
    { step: '--continue', run: REVERT_RUN },
    { step: '--skip', run: PICK_RUN },
    { step: '--skip', run: REVERT_RUN },
  ] as const;

  describe.each(COMMITTING_RESUMES)(
    'Given a $run.label stopped under core.abbrev=4, its last todo line reworded and core.abbrev now 12',
    ({ step, run }) => {
      describe(`When both tools run ${run.command} ${step} and stop again`, () => {
        it(
          'Then both keep the todo line as it was and label the stop with 12 characters',
          async () => {
            // Arrange
            inBoth(run.history.build);
            inBoth((dir) => run.history.advance(dir, 'nine'));
            await startBoth(run);
            if (step === '--continue') resolveInBoth();
            inBoth((dir) => {
              const todo = readGitDir(dir, 'sequencer/todo').replace(/y2\n$/, 'reworded\n');
              writeFileSync(path.join(dir, '.git', 'sequencer/todo'), todo);
              git(dir, 'config', 'core.abbrev', '12');
            });
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', pair.peer, run.command, step], { env: ENV });
            const result = await sut(run[step]);

            // Assert
            expect(result.kind).toBe('conflict');
            expect(readGitDir(pair.peer, 'sequencer/todo')).toMatch(/^\w+ [0-9a-f]{4} reworded\n$/);
            expect(labelLength(pair.peer)).toBe(12);
            expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  const AMBIGUOUS_SKIPS: ReadonlyArray<{
    readonly run: StoppedRun;
    readonly history: History;
    readonly startAt: (commits: ReadonlyArray<string>) => Step;
    readonly after: string;
  }> = [
    {
      run: PICK_RUN,
      history: picking({ tail: 'y3' }),
      startAt: (commits) => (repo) => repo.cherryPick.run({ commits }),
      after: 'y3',
    },
    {
      run: REVERT_RUN,
      history: reverting,
      startAt: (commits) => (repo) => repo.revert.run({ commits }),
      after: 'z',
    },
  ];

  const skippedStateOf = (dir: string) => ({
    index: git(dir, 'ls-files', '--stage'),
    work: git(dir, 'status', '--porcelain'),
    left: ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'MERGE_MSG', 'AUTO_MERGE', 'sequencer/todo'].filter(
      (name) => existsSync(path.join(dir, '.git', name)),
    ),
  });

  describe.each(AMBIGUOUS_SKIPS)(
    'Given a $run.label stopped on a todo id its own first step made ambiguous',
    ({ run, history, startAt, after }) => {
      const startOver = async (commits: ReadonlyArray<string>): Promise<void> => {
        seedColliding(history, 'y2');
        tryRunGitWithExit(['-C', pair.peer, run.command, ...run.flags, ...commits], { env: ENV });
        await withRepo(startAt(commits));
      };

      describe(`When both tools run ${run.command} --skip with a step left`, () => {
        it(
          'Then both reset the stopped step, then refuse the todo',
          async () => {
            // Arrange
            await startOver(['y1', 'y2', after]);
            const sut = withRepo;

            // Act
            const peer = tryRunGitWithExit(['-C', pair.peer, run.command, '--skip'], { env: ENV });
            const caught = await sut<unknown>(run['--skip']).catch((error: unknown) => error);

            // Assert
            expect(peer.exitCode).toBe(128);
            expect((caught as TsgitError).data).toMatchObject({ code: 'AMBIGUOUS_OID_PREFIX' });
            expect(skippedStateOf(pair.peer).left).toEqual(['sequencer/todo']);
            expect(skippedStateOf(pair.ours)).toEqual(skippedStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });

      describe(`When both tools run ${run.command} --skip with no step left`, () => {
        it(
          'Then both end the sequence without looking the id up',
          async () => {
            // Arrange
            await startOver(['y1', 'y2']);
            const sut = withRepo;

            // Act
            const peer = tryRunGitWithExit(['-C', pair.peer, run.command, '--skip'], { env: ENV });
            const result = await sut(run['--skip']);

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(result).toMatchObject({ commits: [] });
            expect(skippedStateOf(pair.peer).left).toEqual([]);
            expect(skippedStateOf(pair.ours)).toEqual(skippedStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each(AMBIGUOUS_SKIPS)(
    'Given a $run.label stopped on its last line, now ambiguous, with a comment under it',
    ({ run, history, startAt }) => {
      describe(`When both tools run ${run.command} --skip`, () => {
        it(
          'Then both look the id up and refuse, the todo kept',
          async () => {
            // Arrange
            const commits = ['y1', 'y2'];
            seedColliding(history, 'y2');
            tryRunGitWithExit(['-C', pair.peer, run.command, ...run.flags, ...commits], {
              env: ENV,
            });
            await withRepo(startAt(commits));
            inBoth((dir) => appendFileSync(path.join(dir, '.git/sequencer/todo'), '# note\n'));
            const sut = withRepo;

            // Act
            const peer = tryRunGitWithExit(['-C', pair.peer, run.command, '--skip'], { env: ENV });
            const caught = await sut<unknown>(run['--skip']).catch((error: unknown) => error);

            // Assert
            expect(peer.exitCode).toBe(128);
            expect((caught as TsgitError).data).toMatchObject({ code: 'AMBIGUOUS_OID_PREFIX' });
            expect(skippedStateOf(pair.peer).left).toEqual(['sequencer/todo']);
            expect(skippedStateOf(pair.ours)).toEqual(skippedStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([PICK_RUN, REVERT_RUN])(
    'Given a stopped $label whose resolution was committed by hand, and staged work',
    (run) => {
      describe(`When both tools run ${run.command} --skip`, () => {
        it(
          'Then both refuse, the staged work kept',
          async () => {
            // Arrange
            inBoth(run.history.build);
            inBoth((dir) => run.history.advance(dir, 'nine'));
            await startBoth(run);
            resolveInBoth();
            inBoth((dir) => {
              git(dir, 'commit', '-q', '-m', 'resolved');
              writeWork(dir, 'g', 'staged\n');
              git(dir, 'add', 'g');
            });
            const sut = withRepo;

            // Act
            const peer = tryRunGitWithExit(['-C', pair.peer, run.command, '--skip'], { env: ENV });
            const caught = await sut<unknown>(run['--skip']).catch((error: unknown) => error);

            // Assert
            expect(peer.exitCode).toBe(128);
            expect(peer.stderr).toContain('there is nothing to skip');
            expect((caught as TsgitError).data).toEqual({
              code: 'NOTHING_TO_SKIP',
              operation: run.command,
            });
            expect(readFileSync(path.join(pair.peer, 'g'), 'utf8')).toBe('staged\n');
            expect(skippedStateOf(pair.ours)).toEqual(skippedStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    { run: PICK_RUN, other: REVERT_RUN, step: '--skip', code: 'NO_OPERATION_IN_PROGRESS' },
    { run: REVERT_RUN, other: PICK_RUN, step: '--skip', code: 'NO_OPERATION_IN_PROGRESS' },
    { run: PICK_RUN, other: REVERT_RUN, step: '--continue', code: 'OPERATION_IN_PROGRESS' },
    { run: REVERT_RUN, other: PICK_RUN, step: '--continue', code: 'OPERATION_IN_PROGRESS' },
  ] as const)('Given a stopped $run.label', ({ run, other, step, code }) => {
    describe(`When both tools run ${other.command} ${step}`, () => {
      it(
        'Then both refuse and leave the stop as it was',
        async () => {
          // Arrange
          inBoth(run.history.build);
          inBoth((dir) => run.history.advance(dir, 'nine'));
          await startBoth(run);
          const before = skippedStateOf(pair.ours);
          const sut = withRepo;

          // Act
          const peer = tryRunGitWithExit(['-C', pair.peer, other.command, step], { env: ENV });
          const caught = await sut<unknown>(other[step]).catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect((caught as TsgitError).data).toMatchObject({ code });
          expect(skippedStateOf(pair.ours)).toEqual(before);
          expect(skippedStateOf(pair.peer)).toEqual(before);
        },
        ROW_TIMEOUT,
      );
    });
  });

  type Replays = 'cherry-pick' | 'revert';

  /**
   * On `side`: `one` and `last` apply cleanly, `cf` conflicts with main, `m1` and `m2` are merges.
   * main also merges `last` with `ours`, so that each can be reverted.
   */
  const buildWithMerges = (dir: string): void => {
    const save = (name: string, content: string, message: string): void => {
      writeWork(dir, name, content);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', message);
    };
    initRepo(dir);
    git(dir, 'checkout', '-q', '-b', 'side');
    save('one', 'one\n', 'one');
    git(dir, 'tag', 'one');
    git(dir, 'checkout', '-q', '-b', 'topic');
    save('t', 't\n', 'topic');
    git(dir, 'checkout', '-q', 'side');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'm1', 'topic');
    git(dir, 'tag', 'm1');
    save('f', 'side\n', 'cf');
    git(dir, 'tag', 'cf');
    save('last', 'last\n', 'last');
    git(dir, 'tag', 'last');
    git(
      dir,
      'tag',
      'm2',
      git(dir, 'commit-tree', 'last^{tree}', '-p', 'last', '-p', 'topic', '-m', 'm2').trim(),
    );
    git(dir, 'checkout', '-q', 'main');
    save('f', 'main\n', 'main');
  };
  const mergeAllIntoMain = (dir: string): string =>
    git(dir, 'merge', '-q', '-s', 'ours', '-m', 'all', 'last');

  /** Built once and copied, so that both tools replay the same ids. */
  const seedWithMerges = (command: Replays): void => {
    buildWithMerges(pair.peer);
    if (command === 'revert') mergeAllIntoMain(pair.peer);
    cpSync(pair.peer, pair.ours, { recursive: true });
  };

  const commitByHand = (dir: string): void => {
    writeWork(dir, 'user', 'user\n');
    git(dir, 'add', 'user');
    git(dir, 'commit', '-q', '-m', 'user commit');
  };
  const stageWork = (dir: string): void => {
    writeWork(dir, 'staged', 'staged\n');
    git(dir, 'add', 'staged');
  };
  const readIfPresent = (dir: string, name: string): string | undefined =>
    existsSync(path.join(dir, '.git', name)) ? readGitDir(dir, name) : undefined;

  /** The commit a state file names, by its subject: the ids of replayed commits hold their dates. */
  const subjectIn = (dir: string, name: string): string | undefined => {
    const oid = readIfPresent(dir, name)?.trim();
    return oid !== undefined && /^[0-9a-f]{40}$/.test(oid)
      ? git(dir, 'log', '-1', '--format=%s', oid)
      : oid;
  };
  const sequenceStateOf = (dir: string) => ({
    log: git(dir, 'log', '--format=%s'),
    status: git(dir, 'status', '--porcelain', '-uall'),
    index: git(dir, 'ls-files', '--stage'),
    pick: subjectIn(dir, 'CHERRY_PICK_HEAD'),
    revert: subjectIn(dir, 'REVERT_HEAD'),
    message: readIfPresent(dir, 'MERGE_MSG'),
    todo: readIfPresent(dir, 'sequencer/todo'),
    head: subjectIn(dir, 'sequencer/head'),
    safety: subjectIn(dir, 'sequencer/abort-safety'),
    opts: readIfPresent(dir, 'sequencer/opts'),
  });

  const SURFACE = {
    'cherry-pick': (repo: Repository) => repo.cherryPick,
    revert: (repo: Repository) => repo.revert,
  } as const;
  const runInBoth = async (
    command: Replays,
    commits: ReadonlyArray<string>,
    noCommit = false,
  ): Promise<number> => {
    const flags = noCommit ? ['-n'] : [];
    const peer = tryRunGitWithExit(['-C', pair.peer, command, ...flags, ...commits], { env: ENV });
    await withRepo<unknown>((repo) => SURFACE[command](repo).run({ commits, noCommit })).catch(
      () => undefined,
    );
    return peer.exitCode;
  };
  const stepInBoth = async (command: Replays, step: 'continue' | 'skip' | 'abort') => {
    const peer = tryRunGitWithExit(['-C', pair.peer, command, `--${step}`], { env: ENV });
    const ours = await withRepo<unknown>((repo) => SURFACE[command](repo)[step]()).catch(
      (error: unknown) => error,
    );
    return { peer, ours };
  };

  describe.each([
    { command: 'cherry-pick', commits: ['one', 'm1', 'm2'] },
    { command: 'revert', commits: ['one', 'm1', 'm2'] },
  ] as const)(
    'Given a $command stopped on a merge, a commit made by hand, and a --continue refused on the next merge',
    ({ command, commits }) => {
      const reachRefusal = async (): Promise<void> => {
        seedWithMerges(command);
        await runInBoth(command, commits);
        inBoth(commitByHand);
        await stepInBoth(command, 'continue');
        inBoth(stageWork);
      };

      describe('When both tools skip', () => {
        it(
          'Then both refuse and keep the staged work',
          async () => {
            // Arrange
            await reachRefusal();
            const sut = stepInBoth;

            // Act
            const { peer, ours } = await sut(command, 'skip');

            // Assert
            expect(peer.stderr).toContain('there is nothing to skip');
            expect((ours as TsgitError).data).toEqual({
              code: 'NOTHING_TO_SKIP',
              operation: command,
            });
            expect(sequenceStateOf(pair.peer).status).toBe('A  staged\n');
            expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });

      describe('When both tools abort', () => {
        it(
          'Then neither rewinds, and only the sequence goes',
          async () => {
            // Arrange
            await reachRefusal();
            const sut = stepInBoth;

            // Act
            const { peer, ours } = await sut(command, 'abort');

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(peer.stderr).toContain('You seem to have moved HEAD');
            expect(ours).toMatchObject({
              rewound: false,
              head: oidAt(pair.ours, 'HEAD'),
            });
            expect(sequenceStateOf(pair.peer)).toMatchObject({
              status: 'A  staged\n',
              todo: undefined,
            });
            expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    { state: 'as the stop left it', damage: undefined, exitCode: 0, rewound: true },
    { state: 'lost', damage: (file: string) => rmSync(file), exitCode: 0, rewound: false },
    {
      state: 'empty',
      damage: (file: string) => writeFileSync(file, ''),
      exitCode: 128,
      rewound: undefined,
    },
    {
      state: 'not an id',
      damage: (file: string) => writeFileSync(file, 'zz\n'),
      exitCode: 128,
      rewound: undefined,
    },
  ])(
    'Given a cherry-pick stopped on a conflict, its abort-safety $state',
    ({ damage, exitCode, rewound }) => {
      describe('When both tools abort', () => {
        it(
          'Then both leave the same state',
          async () => {
            // Arrange
            seedWithMerges('cherry-pick');
            await runInBoth('cherry-pick', ['one', 'cf']);
            inBoth(stageWork);
            inBoth((dir) => damage?.(path.join(dir, '.git/sequencer/abort-safety')));
            const sut = stepInBoth;

            // Act
            const { peer, ours } = await sut('cherry-pick', 'abort');

            // Assert
            expect(peer.exitCode).toBe(exitCode);
            expect(ours instanceof TsgitError).toBe(exitCode !== 0);
            expect((ours as { readonly rewound?: boolean }).rewound).toBe(rewound);
            expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a cherry-pick whose first step conflicts and whose second is a merge', () => {
    describe('When both tools continue past the conflict', () => {
      it(
        'Then both stop on the merge with the same abort-safety',
        async () => {
          // Arrange
          seedWithMerges('cherry-pick');
          await runInBoth('cherry-pick', ['cf', 'm1', 'last']);
          inBoth((dir) => {
            writeWork(dir, 'f', 'resolved\n');
            git(dir, 'add', 'f');
          });
          const sut = stepInBoth;

          // Act
          const { peer, ours } = await sut('cherry-pick', 'continue');

          // Assert
          expect(peer.exitCode).toBe(128);
          expect((ours as TsgitError).data).toMatchObject({
            code: 'CHERRY_PICK_MERGE_NO_MAINLINE',
          });
          expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { command: 'cherry-pick', commits: ['one', 'm1', 'cf'], dirty: false },
    { command: 'cherry-pick', commits: ['m1', 'one'], dirty: false },
    { command: 'cherry-pick', commits: ['one', 'cf', 'm1'], dirty: true },
    { command: 'cherry-pick', commits: ['one', 'm1'], dirty: false },
    { command: 'revert', commits: ['one', 'm1'], dirty: false },
    { command: 'revert', commits: ['m1', 'one'], dirty: false },
  ] as const)(
    'Given $command -n $commits, local changes in the way: $dirty',
    ({ command, commits, dirty }) => {
      describe('When both tools run it, then skip until the sequence ends', () => {
        it(
          'Then every stop leaves the same state',
          async () => {
            // Arrange
            seedWithMerges(command);
            if (dirty) inBoth((dir) => writeWork(dir, 'f', 'dirty\n'));
            const sut = runInBoth;

            // Act
            const exitCode = await sut(command, commits, true);

            // Assert
            expect(exitCode).toBe(128);
            expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
            for (const _ of commits) {
              await stepInBoth(command, 'skip');
              expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
            }
            expect(sequenceStateOf(pair.peer).todo).toBeUndefined();
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    { command: 'cherry-pick', lone: 'm2' },
    { command: 'cherry-pick', lone: 'last' },
    { command: 'cherry-pick', lone: 'cf' },
    { command: 'revert', lone: 'm2' },
    { command: 'revert', lone: 'last' },
  ] as const)(
    'Given a stopped $command, a commit made by hand, then a lone $command -n $lone',
    ({ command, lone }) => {
      describe.each(['skip', 'abort'] as const)('When both tools run --%s', (step) => {
        it(
          'Then both leave the same state',
          async () => {
            // Arrange
            seedWithMerges(command);
            await runInBoth(command, ['one', 'm1', 'last']);
            inBoth(commitByHand);
            await runInBoth(command, [lone], true);
            const beside = sequenceStateOf(pair.ours);
            const besidePeer = sequenceStateOf(pair.peer);
            const sut = stepInBoth;

            // Act
            const { peer, ours } = await sut(command, step);

            // Assert
            expect(beside).toEqual(besidePeer);
            expect(ours instanceof TsgitError).toBe(peer.exitCode === 128);
            expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    { commits: ['m1', 'm2'], inTheWay: undefined, noCommit: true },
    { commits: ['m1', 'one', 'last'], inTheWay: 'one', noCommit: true },
    { commits: ['m1', 'one', 'm2'], inTheWay: undefined, noCommit: false },
  ] as const)(
    'Given a cherry-pick of $commits stopped on its merge (no commit: $noCommit), and a commit made by hand',
    ({ commits, inTheWay, noCommit }) => {
      describe('When both tools go on', () => {
        it(
          'Then both are refused with the same state',
          async () => {
            // Arrange
            seedWithMerges('cherry-pick');
            await runInBoth('cherry-pick', commits, noCommit);
            inBoth(commitByHand);
            if (inTheWay !== undefined) inBoth((dir) => writeWork(dir, inTheWay, 'untracked\n'));
            const sut = stepInBoth;

            // Act
            const { peer, ours } = await sut('cherry-pick', 'continue');

            // Assert
            expect(peer.exitCode).toBe(128);
            expect(ours).toBeInstanceOf(TsgitError);
            expect(sequenceStateOf(pair.ours)).toEqual(sequenceStateOf(pair.peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  const withoutIdentity = (dir: string): void => {
    git(dir, 'config', '--unset', 'user.name');
    git(dir, 'config', '--unset', 'user.email');
    git(dir, 'config', 'user.useConfigOnly', 'true');
  };
  const withoutParent = (dir: string): void => {
    const parent = git(dir, 'rev-parse', 'own~1').trim();
    rmSync(path.join(dir, '.git/objects', parent.slice(0, 2), parent.slice(2)));
  };
  const withoutBlob = (dir: string): void => {
    const blob = git(dir, 'rev-parse', 'own:f').trim();
    rmSync(path.join(dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));
  };
  const withoutTree = (dir: string): void => {
    const tree = git(dir, 'rev-parse', 'own^{tree}').trim();
    rmSync(path.join(dir, '.git/objects', tree.slice(0, 2), tree.slice(2)));
  };
  const withHeldBranch = (dir: string): void =>
    writeFileSync(path.join(dir, '.git/refs/heads/main.lock'), '');

  describe.each([
    {
      command: 'cherry-pick',
      own: 'cf',
      cause: 'a missing blob to merge',
      break: withoutBlob,
      safety: 'main',
    },
    {
      command: 'cherry-pick',
      own: 'last',
      cause: 'a missing tree',
      break: withoutTree,
      safety: 'user commit',
    },
    {
      command: 'cherry-pick',
      own: 'last',
      cause: 'no identity',
      break: withoutIdentity,
      safety: 'main',
    },
    {
      command: 'cherry-pick',
      own: 'last',
      cause: 'a missing parent',
      break: withoutParent,
      safety: 'main',
    },
    {
      command: 'cherry-pick',
      own: 'last',
      cause: 'a held branch',
      break: withHeldBranch,
      safety: 'user commit',
    },
    {
      command: 'revert',
      own: 'HEAD~1',
      cause: 'no identity',
      break: withoutIdentity,
      safety: 'all',
    },
    {
      command: 'revert',
      own: 'HEAD~1',
      cause: 'a held branch',
      break: withHeldBranch,
      safety: 'user commit',
    },
  ] as const)(
    'Given a $command stopped on a merge, a commit made by hand, and $cause',
    ({ command, own, break: breakIt, safety }) => {
      describe.each(['--continue', 'a lone run'] as const)(
        'When %s fails on the next commit',
        (how) => {
          it(
            'Then both leave the same abort-safety',
            async () => {
              // Arrange
              seedWithMerges(command);
              inBoth((dir) => git(dir, 'tag', 'own', own));
              await runInBoth(command, ['m1', 'own']);
              inBoth(commitByHand);
              inBoth(breakIt);
              const sut = {
                '--continue': () => stepInBoth(command, 'continue'),
                'a lone run': () => runInBoth(command, ['own']),
              };

              // Act
              await sut[how]();

              // Assert
              expect(subjectIn(pair.peer, 'sequencer/abort-safety')?.trim()).toBe(safety);
              expect(subjectIn(pair.ours, 'sequencer/abort-safety')?.trim()).toBe(safety);
              expect(git(pair.ours, 'log', '-1', '--format=%s')).toBe('user commit\n');
            },
            ROW_TIMEOUT,
          );
        },
      );
    },
  );

  describe('Given a commit whose parent is missing', () => {
    describe('When both tools pick it with no commit, after a clean one', () => {
      it(
        'Then both keep the clean one applied and stop at it',
        async () => {
          // Arrange
          seedWithMerges('cherry-pick');
          inBoth((dir) => git(dir, 'tag', 'own', 'last'));
          inBoth(withoutParent);
          const sut = runInBoth;

          // Act
          const exitCode = await sut('cherry-pick', ['one', 'own'], true);

          // Assert
          const state = sequenceStateOf(pair.ours);
          expect(exitCode).toBe(128);
          expect(state.status).toContain('A  one\n');
          expect(state).toEqual(sequenceStateOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { command: 'cherry-pick', steps: ['abort'] },
    { command: 'revert', steps: ['skip', 'abort'] },
  ] as const)(
    'Given a stopped $command, a commit made by hand, and a --continue that failed for want of an identity',
    ({ command, steps }) => {
      describe.each(steps)('When both tools run --%s', (step) => {
        it(
          'Then both keep the commit and the staged work',
          async () => {
            // Arrange
            seedWithMerges(command);
            inBoth((dir) => git(dir, 'tag', 'own', command === 'revert' ? 'HEAD~1' : 'last'));
            await runInBoth(command, ['m1', 'own']);
            inBoth(commitByHand);
            inBoth(withoutIdentity);
            await stepInBoth(command, 'continue');
            inBoth((dir) => {
              git(dir, 'config', 'user.name', 'Ada');
              git(dir, 'config', 'user.email', 'ada@example.com');
            });
            inBoth(stageWork);
            const sut = stepInBoth;

            // Act
            await sut(command, step);

            // Assert
            const kept = sequenceStateOf(pair.ours);
            expect(kept.log.startsWith('user commit\n')).toBe(true);
            expect(kept.status).toContain('A  staged\n');
            expect(kept.safety).toEqual(sequenceStateOf(pair.peer).safety);
            expect(kept.todo).toEqual(sequenceStateOf(pair.peer).todo);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given core.abbrev=4 and a staged change', () => {
    describe('When both tools pick two commits', () => {
      it(
        'Then both refuse and leave the same todo',
        async () => {
          // Arrange
          const history = picking({});
          inBoth((dir) => {
            history.build(dir);
            history.advance(dir, 'nine');
            writeWork(dir, 'g', 'staged\n');
            git(dir, 'add', 'g');
          });
          const sut = withRepo;

          // Act
          const peer = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', 'y1', 'y2'], {
            env: ENV,
          });
          const caught = await sut((repo) => repo.cherryPick.run({ commits: ['y1', 'y2'] })).catch(
            (error: unknown) => error,
          );

          // Assert
          expect(peer.exitCode).not.toBe(0);
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
          expect(readGitDir(pair.ours, 'sequencer/todo')).toBe(
            readGitDir(pair.peer, 'sequencer/todo'),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});

// A path holding a newline is a POSIX file name.
describe.skipIf(!GIT_AVAILABLE || !POSIX)('conflicted path holding a newline interop', () => {
  const NEWLINE_PATH = 'a\nb';
  const ENV = {
    ...runGitEnv(),
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
  };
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('cherry-pick-newline-path');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  /** `side` and `main` each edit the path their own way; `main` is checked out. */
  const buildClash = (dir: string): void => {
    const commit = (content: string, message: string): void => {
      writeWork(dir, NEWLINE_PATH, content);
      git(dir, 'add', NEWLINE_PATH);
      gitCommit(dir, message);
    };
    runGit(['init', '-q', '-b', 'main', dir]);
    configGit(dir);
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'merge.conflictStyle', 'merge');
    commit('x\n', 'base');
    git(dir, 'checkout', '-q', '-b', 'side');
    commit('side\n', 'side');
    git(dir, 'checkout', '-q', 'main');
    commit('main\n', 'main');
  };

  const mergeMsgOf = (dir: string): string =>
    readFileSync(path.join(dir, '.git', 'MERGE_MSG'), 'utf8');

  describe.each([
    {
      command: 'cherry-pick',
      run: (repo: Repository) => repo.cherryPick.run({ commits: ['side'] }),
    },
    { command: 'merge', run: (repo: Repository) => repo.merge.run({ rev: 'side' }) },
  ])('Given both sides editing a path holding a newline', ({ command, run }) => {
    describe(`When both tools run ${command}`, () => {
      it('Then MERGE_MSG comments every line of the path as git does', async () => {
        // Arrange
        buildClash(pair.peer);
        buildClash(pair.ours);
        const sut = await openRepository({ cwd: pair.ours });

        // Act
        const peer = tryRunGitWithExit(['-C', pair.peer, command, 'side'], { env: ENV });
        const result = await run(sut);

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(result.kind).toBe('conflict');
        expect(mergeMsgOf(pair.peer)).toContain('# Conflicts:\n#\ta\n# b\n');
        expect(mergeMsgOf(pair.ours)).toBe(mergeMsgOf(pair.peer));
        await sut.dispose();
      });
    });
  });
});

const RAW_MESSAGE = 's  \n\n# c\nbody\n\n\n';

describe.skipIf(!GIT_AVAILABLE)(
  'cherry-pick interop — the message of a pick',
  { timeout: 60_000 },
  () => {
    let root = '';
    let histories = 0;

    beforeAll(() => {
      root = makeScratchRoot('pick-message');
    });
    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const open = trackedRepositories();

    const commitAs = (dir: string, tag: string, file: string, message: string): void => {
      writeFileSync(path.join(dir, file), `${tag}\n`);
      const messageFile = path.join(dir, '.git', 'message');
      writeFileSync(messageFile, message);
      runGitSteps(dir, [
        ['add', file],
        ['commit', '-q', '--cleanup=verbatim', '--allow-empty-message', '-F', messageFile],
        ['tag', tag],
      ]);
    };

    /** `side` holds cf and kf, which clash with `main`, and one and two, which do not. */
    const buildMessageHistory = (dir: string, message: string): void => {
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
        ['checkout', '-qb', 'side'],
      ]);
      commitAs(dir, 'cf', 'f', message);
      commitAs(dir, 'one', 'n', message);
      commitAs(dir, 'kf', 'k', message);
      commitAs(dir, 'two', 'o', message);
      runGitSteps(dir, [['checkout', '-q', 'main']]);
      writeWork(dir, 'f', 'main\n');
      writeWork(dir, 'k', 'main\n');
      runGitSteps(dir, [['commit', '-qam', 'main']]);
    };

    const twinsWith = (label: string, message: string, prepare: (dir: string) => void) => {
      histories += 1;
      const seed = path.join(root, `seed-${histories}`);
      buildMessageHistory(seed, message);
      const twins = copyTwins(seed, root, `${label}-${histories}`);
      prepare(twins.git);
      prepare(twins.ours);
      return twins;
    };

    const cleanupSetTo =
      (mode: string | undefined) =>
      (dir: string): void => {
        if (mode !== undefined) runGitSteps(dir, [['config', 'commit.cleanup', mode]]);
      };

    const resolveClash = (dir: string): void => {
      writeWork(dir, 'f', 'resolved\n');
      runGitSteps(dir, [['add', 'f']]);
    };

    describe.each([
      { path: 'a single pick', args: ['one'], input: { commits: ['one'] } },
      { path: 'a sequence', args: ['one', 'two'], input: { commits: ['one', 'two'] } },
      {
        path: 'a pick that allows an empty one',
        args: ['--allow-empty', 'one'],
        input: { commits: ['one'], allowEmpty: true },
      },
    ])('Given $path', ({ path: label, args, input }) => {
      describe.each([undefined, 'strip', 'whitespace'])(
        'When both tools run it with commit.cleanup %s',
        (mode) => {
          it('Then every commit and state file is the same', async () => {
            // Arrange
            const twins = twinsWith(label, RAW_MESSAGE, cleanupSetTo(mode));
            const repo = await open({ cwd: twins.ours });
            const sut = repo.cherryPick.run;

            // Act
            const peer = runGitSteps(twins.git, [['cherry-pick', ...args]]);
            const result = await withFixedClock(() => sut(input));

            // Assert
            expect(peer).toEqual([0]);
            expect(result.kind).toBe('picked');
            expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
          });
        },
      );
    });

    describe.each([
      {
        verb: '--continue',
        settle: resolveClash,
        run: (repo: Repository) => repo.cherryPick.continue(),
      },
      {
        verb: '--skip',
        settle: (_dir: string): void => undefined,
        run: (repo: Repository) => repo.cherryPick.skip(),
      },
    ])('Given a sequence stopped on a conflict', ({ verb, settle, run }) => {
      describe.each([undefined, 'strip', 'whitespace'])(
        `When both tools go on with ${verb} and commit.cleanup %s`,
        (mode) => {
          it('Then every commit and state file is the same', async () => {
            // Arrange
            const twins = twinsWith(verb, RAW_MESSAGE, cleanupSetTo(mode));
            const repo = await open({ cwd: twins.ours });
            runGitSteps(twins.git, [['cherry-pick', 'cf', 'one']]);
            await withFixedClock(() => repo.cherryPick.run({ commits: ['cf', 'one'] }));
            settle(twins.git);
            settle(twins.ours);
            const sut = run;

            // Act
            const peer = runGitSteps(twins.git, [['cherry-pick', verb]]);
            const result = await withFixedClock(() => sut(repo));

            // Assert
            expect(peer).toEqual([0]);
            expect(result.kind).toBe('picked');
            expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
          });
        },
      );
    });

    const stopBoth = async (
      twins: { readonly git: string; readonly ours: string },
      noCommit: boolean,
    ) => {
      const repo = await open({ cwd: twins.ours });
      const peer = runGitSteps(twins.git, [
        ['cherry-pick', ...(noCommit ? ['-n'] : []), 'cf', 'one'],
      ]);
      const result = await withFixedClock(() =>
        repo.cherryPick.run({ commits: ['cf', 'one'], noCommit }),
      );
      return { repo, peer, result };
    };

    describe.each(['strip', 'whitespace', 'verbatim', 'scissors'])(
      'Given commit.cleanup %s and a sequence that conflicts',
      (mode) => {
        describe.each([false, true])('When both tools run it with no-commit %s', (noCommit) => {
          it('Then every state file is the same', async () => {
            // Arrange
            const twins = twinsWith(`stored-${mode}-${noCommit}`, RAW_MESSAGE, cleanupSetTo(mode));
            const sut = stopBoth;

            // Act
            const { peer, result } = await sut(twins, noCommit);

            // Assert
            expect(peer).toEqual([1]);
            expect(result.kind).toBe('conflict');
            expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
          });
        });
      },
    );

    describe.each([
      {
        label: 'a single pick',
        message: RAW_MESSAGE,
        args: ['cf'],
        input: { commits: ['cf'] },
      },
      {
        label: 'a pick that records its origin',
        message: RAW_MESSAGE,
        args: ['-x', 'cf'],
        input: { commits: ['cf'], recordOrigin: true },
      },
      {
        label: 'a pick that does not commit',
        message: RAW_MESSAGE,
        args: ['-n', 'cf'],
        input: { commits: ['cf'], noCommit: true },
      },
      {
        label: 'an empty message under -x -n',
        message: '',
        args: ['-n', '-x', 'cf'],
        input: { commits: ['cf'], recordOrigin: true, noCommit: true },
      },
    ])('Given commit.cleanup scissors and $label', ({ label, message, args, input }) => {
      describe('When both tools stop on the conflict', () => {
        it('Then every state file is the same', async () => {
          // Arrange
          const twins = twinsWith(`cut-${label}`, message, cleanupSetTo('scissors'));
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = runGitSteps(twins.git, [['cherry-pick', ...args]]);
          const result = await withFixedClock(() => sut(input));

          // Assert
          expect(peer).toEqual([1]);
          expect(result.kind).toBe('conflict');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe.each([
      { stored: 'strip', current: 'scissors' },
      { stored: 'scissors', current: 'strip' },
    ])(
      'Given a sequence stopped under $stored, then commit.cleanup $current',
      ({ stored, current }) => {
        describe('When both tools skip to another conflict', () => {
          it('Then every state file is the same', async () => {
            // Arrange
            const twins = twinsWith(`stopped-again-${stored}`, RAW_MESSAGE, cleanupSetTo(stored));
            const repo = await open({ cwd: twins.ours });
            runGitSteps(twins.git, [['cherry-pick', 'cf', 'kf']]);
            await withFixedClock(() => repo.cherryPick.run({ commits: ['cf', 'kf'] }));
            for (const dir of [twins.git, twins.ours]) cleanupSetTo(current)(dir);
            const sut = repo.cherryPick.skip;

            // Act
            const peer = runGitSteps(twins.git, [['cherry-pick', '--skip']]);
            const result = await withFixedClock(() => sut());

            // Assert
            expect(peer).toEqual([1]);
            expect(result.kind).toBe('conflict');
            expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
          });
        });
      },
    );

    describe.each([
      { label: 'unset', change: ['config', '--unset', 'commit.cleanup'] },
      { label: 'whitespace', change: ['config', 'commit.cleanup', 'whitespace'] },
      { label: 'verbatim', change: ['config', 'commit.cleanup', 'verbatim'] },
    ])('Given a sequence stopped under strip, then commit.cleanup $label', ({ label, change }) => {
      describe('When both tools skip', () => {
        it('Then every commit and state file is the same', async () => {
          // Arrange
          const twins = twinsWith(`changed-${label}`, RAW_MESSAGE, cleanupSetTo('strip'));
          const { repo } = await stopBoth(twins, false);
          for (const dir of [twins.git, twins.ours]) runGitSteps(dir, [change]);
          const sut = repo.cherryPick.skip;

          // Act
          const peer = runGitSteps(twins.git, [['cherry-pick', '--skip']]);
          const result = await withFixedClock(() => sut());

          // Assert
          expect(peer).toEqual([0]);
          expect(result.kind).toBe('picked');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const settleUnconfigured = (dir: string): void => {
      resolveClash(dir);
      runGitSteps(dir, [['config', '--unset', 'commit.cleanup']]);
    };

    describe('Given a sequence tsgit stopped under strip', () => {
      describe('When git continues it with no commit.cleanup left', () => {
        it('Then every commit and state file is the one git alone leaves', async () => {
          // Arrange
          const twins = twinsWith('tsgit-then-git', RAW_MESSAGE, cleanupSetTo('strip'));
          const sut = stopBoth;

          // Act
          await sut(twins, false);
          settleUnconfigured(twins.git);
          settleUnconfigured(twins.ours);
          const peer = runGitSteps(twins.git, [['cherry-pick', '--continue']]);
          const result = runGitSteps(twins.ours, [['cherry-pick', '--continue']]);

          // Assert
          expect(peer).toEqual([0]);
          expect(result).toEqual([0]);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given a sequence git stopped under strip', () => {
      describe('When tsgit continues it with no commit.cleanup left', () => {
        it('Then every commit and state file is the one git alone leaves', async () => {
          // Arrange
          const twins = twinsWith('git-then-tsgit', RAW_MESSAGE, cleanupSetTo('strip'));
          for (const dir of [twins.git, twins.ours]) {
            runGitSteps(dir, [['cherry-pick', 'cf', 'one']]);
            settleUnconfigured(dir);
          }
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.continue;

          // Act
          const peer = runGitSteps(twins.git, [['cherry-pick', '--continue']]);
          const result = await withFixedClock(() => sut());

          // Assert
          expect(peer).toEqual([0]);
          expect(result.kind).toBe('picked');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const storedByHand = async (label: string, entries: string) => {
      const twins = twinsWith(label, RAW_MESSAGE, unconfigured);
      const { repo } = await stopBoth(twins, false);
      for (const dir of [twins.git, twins.ours]) {
        writeFileSync(path.join(dir, '.git', 'sequencer', 'opts'), `[options]\n${entries}`);
      }
      return { twins, repo };
    };

    const INVALID_WORD = 'CONFIG_INVALID_ENUM_VALUE';
    const NO_VALUE = 'CONFIG_MISSING_VALUE';

    const REFUSED_ENTRIES = [
      {
        label: 'bogus',
        entries: '\tdefault-msg-cleanup = bogus\n',
        code: INVALID_WORD,
        reason: 'Invalid cleanup mode bogus\n',
      },
      {
        label: 'bogus before strip',
        entries: '\tdefault-msg-cleanup = bogus\n\tdefault-msg-cleanup = strip\n',
        code: INVALID_WORD,
        reason: 'Invalid cleanup mode bogus\n',
      },
      {
        label: 'strip before bogus',
        entries: '\tdefault-msg-cleanup = strip\n\tdefault-msg-cleanup = bogus\n',
        code: INVALID_WORD,
        reason: 'Invalid cleanup mode bogus\n',
      },
      {
        label: 'no value before strip',
        entries: '\tdefault-msg-cleanup\n\tdefault-msg-cleanup = strip\n',
        code: NO_VALUE,
        reason: "invalid value for 'options.default-msg-cleanup': '(null)'\n",
      },
      {
        label: 'an empty value',
        entries: '\tdefault-msg-cleanup =\n',
        code: INVALID_WORD,
        reason: 'Invalid cleanup mode \n',
      },
      {
        label: 'STRIP',
        entries: '\tdefault-msg-cleanup = STRIP\n',
        code: INVALID_WORD,
        reason: 'Invalid cleanup mode STRIP\n',
      },
    ];

    describe.each(REFUSED_ENTRIES)('Given opts holding $label by hand', (row) => {
      describe('When both tools skip', () => {
        it('Then both refuse and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await storedByHand(`refused-${row.label}`, row.entries);
          const sut = repo.cherryPick.skip;

          // Act
          const peer = peerPick(twins.git, ['--skip']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain(row.reason);
          expect((caught as TsgitError).data.code).toBe(row.code);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe.each([
      {
        label: 'strip before verbatim',
        entries: '\tdefault-msg-cleanup = strip\n\tdefault-msg-cleanup = verbatim\n',
      },
      { label: 'the key in upper case', entries: '\tDEFAULT-MSG-CLEANUP = strip\n' },
      { label: 'default', entries: '\tdefault-msg-cleanup = default\n' },
    ])('Given opts holding $label by hand', ({ label, entries }) => {
      describe('When both tools skip', () => {
        it('Then every commit and state file is the same', async () => {
          // Arrange
          const { twins, repo } = await storedByHand(`accepted-${label}`, entries);
          const sut = repo.cherryPick.skip;

          // Act
          const peer = runGitSteps(twins.git, [['cherry-pick', '--skip']]);
          const result = await withFixedClock(() => sut());

          // Assert
          expect(peer).toEqual([0]);
          expect(result.kind).toBe('picked');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given opts holding bogus by hand and a resolved conflict', () => {
      describe('When both tools continue', () => {
        it('Then both refuse and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await storedByHand(
            'refused-continue',
            '\tdefault-msg-cleanup = bogus\n',
          );
          resolveClash(twins.git);
          resolveClash(twins.ours);
          const sut = repo.cherryPick.continue;

          // Act
          const peer = peerPick(twins.git, ['--continue']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('Invalid cleanup mode bogus\n');
          expect((caught as TsgitError).data.code).toBe(INVALID_WORD);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });

      describe('When both tools abort', () => {
        it('Then both return and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await storedByHand(
            'refused-abort',
            '\tdefault-msg-cleanup = bogus\n',
          );
          const sut = repo.cherryPick.abort;

          // Act
          const peer = runGitSteps(twins.git, [['cherry-pick', '--abort']]);
          await withFixedClock(() => sut());

          // Assert
          expect(peer).toEqual([0]);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    /** A lone conflict beside a hand-written options file and no todo. */
    const loneStopWith = async (entries: string) => {
      const twins = twinsWith('lone-options', RAW_MESSAGE, unconfigured);
      const repo = await open({ cwd: twins.ours });
      peerPick(twins.git, ['cf']);
      await withFixedClock(() => repo.cherryPick.run({ commits: ['cf'] }));
      for (const dir of [twins.git, twins.ours]) {
        mkdirSync(path.join(dir, '.git', 'sequencer'));
        writeFileSync(path.join(dir, '.git', 'sequencer', 'opts'), `[options]\n${entries}`);
      }
      return { twins, repo };
    };

    describe.each([
      {
        label: 'bogus',
        entries: '\tdefault-msg-cleanup = bogus\n',
        code: INVALID_WORD,
        reason: 'Invalid cleanup mode bogus\n',
      },
      {
        label: 'no value',
        entries: '\tdefault-msg-cleanup\n',
        code: NO_VALUE,
        reason: "invalid value for 'options.default-msg-cleanup': '(null)'\n",
      },
    ])('Given a lone stop and opts holding $label by hand', ({ entries, code, reason }) => {
      describe('When both tools continue the resolved conflict', () => {
        it('Then both refuse before committing and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await loneStopWith(entries);
          resolveClash(twins.git);
          resolveClash(twins.ours);
          const sut = repo.cherryPick.continue;

          // Act
          const peer = peerPick(twins.git, ['--continue']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain(reason);
          expect((caught as TsgitError).data.code).toBe(code);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });

      describe('When both tools skip', () => {
        it('Then both refuse after the reset and leave the same state', async () => {
          // Arrange
          const { twins, repo } = await loneStopWith(entries);
          const sut = repo.cherryPick.skip;

          // Act
          const peer = peerPick(twins.git, ['--skip']);
          const caught = await sut().catch((error: unknown) => error);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain(reason);
          expect((caught as TsgitError).data.code).toBe(code);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const CUT_BELOW = '------------------------ >8 ------------------------\nbelow\n';

    const configured =
      (key: string, value: string) =>
      (dir: string): void => {
        runGitSteps(dir, [['config', key, value]]);
      };
    const unconfigured = (_dir: string): void => undefined;

    describe.each([
      {
        label: 'a `#` separator',
        message: 's\n\nBug #42\n',
        set: configured('trailer.separators', '#'),
      },
      { label: 'the default separators', message: 's\n\nBug #42\n', set: unconfigured },
      {
        label: 'no separator at all',
        message: 's\n\nNote: something\n',
        set: configured('trailer.separators', ''),
      },
      {
        label: 'a token key',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.q.key', 'Acked'),
      },
      {
        label: 'a token where',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.Acked.where', 'end'),
      },
      {
        label: 'a token ifexists',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.Acked.ifexists', 'add'),
      },
      {
        label: 'a token ifmissing',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.Acked.ifmissing', 'add'),
      },
      {
        label: 'a token command',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.Acked.command', 'true'),
      },
      {
        label: 'a token cmd',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.Acked.cmd', 'true'),
      },
      {
        label: 'an unknown token variable',
        message: 's\n\nAcked: b\nplain\n',
        set: configured('trailer.Acked.foo', 'x'),
      },
      { label: 'no token', message: 's\n\nAcked: b\nplain\n', set: unconfigured },
      {
        label: 'a token and its upper case beyond ASCII',
        message: 's\n\nplain\nAcked: b\n',
        set: (dir: string): void => {
          configured('trailer.\u00e9.key', 'Acked')(dir);
          configured('trailer.\u00c9.key', 'Zed')(dir);
        },
      },
      {
        label: 'a `;` comment under a `;` comment string',
        message: 's\n\nFoo: a\n; note\n',
        set: configured('core.commentChar', ';'),
      },
      {
        label: 'a comment under a comment string that is not ASCII',
        message: 's\n\nFoo: a\n§ note\n',
        set: configured('core.commentString', '§'),
      },
      {
        label: 'the character of the first byte of a separator',
        message: 's\n\nFoo\u00c2 a\n',
        set: configured('trailer.separators', '§'),
      },
      {
        label: 'a `;` cut line under a `;` comment string',
        message: `s\n\nFoo: a\n; ${CUT_BELOW}`,
        set: configured('core.commentChar', ';'),
      },
      {
        label: 'a `#` comment under a `;` comment string',
        message: 's\n\nFoo: a\n# note\n',
        set: configured('core.commentChar', ';'),
      },
      {
        label: 'a `#` cut line under a `;` comment string',
        message: `s\n\nFoo: a\n# ${CUT_BELOW}`,
        set: configured('core.commentChar', ';'),
      },
    ])('Given a picked message and $label', ({ message, set }) => {
      describe('When both tools pick it with -x', () => {
        it('Then every commit and state file is the same', async () => {
          // Arrange
          const twins = twinsWith('origin', message, set);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = runGitSteps(twins.git, [['cherry-pick', '-x', 'one']]);
          await withFixedClock(() => sut({ commits: ['one'], recordOrigin: true }));

          // Assert
          expect(peer).toEqual([0]);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const PICK_ENV = {
      ...runGitEnv(),
      GIT_AUTHOR_NAME: 'a',
      GIT_AUTHOR_EMAIL: 'a@a',
      GIT_COMMITTER_NAME: 'a',
      GIT_COMMITTER_EMAIL: 'a@a',
      GIT_AUTHOR_DATE: FIXED_DATE,
      GIT_COMMITTER_DATE: FIXED_DATE,
      GIT_EDITOR: 'true',
    };
    const peerPick = (dir: string, args: ReadonlyArray<string>) =>
      tryRunGitWithExit(['-C', dir, 'cherry-pick', ...args], { env: PICK_ENV });

    const appendConfig = (dir: string, block: string): void => {
      appendFileSync(path.join(dir, '.git', 'config'), block);
    };
    const lineOf = (dir: string, entry: string): number =>
      readFileSync(path.join(dir, '.git', 'config'), 'utf8')
        .split('\n')
        .indexOf(entry) + 1;

    const SEPARATORS = '[trailer]\n\tseparators\n';
    const PLACEMENT = '\twhere\n\tifexists\n\tifmissing\n';

    /** git refuses every command under this entry, the reads of the comparison included. */
    const UNREADABLE = '[core]\n\tabbrev = abc\n';

    const dropUnreadable = (dir: string): void => {
      const config = path.join(dir, '.git', 'config');
      writeFileSync(config, readFileSync(config, 'utf8').replace(UNREADABLE, ''));
    };

    /** What each tool refused with and left behind; git's refusal reads as the data ours should carry. */
    const refusalsOf = async (
      twins: { readonly git: string; readonly ours: string },
      key: string,
      args: ReadonlyArray<string>,
      act: () => Promise<unknown>,
    ) => {
      const peer = peerPick(twins.git, args);
      const caught = await withFixedClock(act).catch((error: unknown) => error);
      const isRefused = peer.exitCode === 128 && peer.stderr.includes(`missing value for '${key}'`);
      const missingValue = {
        code: 'CONFIG_MISSING_VALUE',
        key,
        source: path.join(twins.ours, '.git', 'config'),
        line: lineOf(twins.ours, `\t${key.slice(key.lastIndexOf('.') + 1)}`),
      };
      dropUnreadable(twins.git);
      dropUnreadable(twins.ours);
      return {
        ours: { refusal: (caught as TsgitError).data, state: noCommitState(twins.ours) },
        git: { refusal: isRefused ? missingValue : peer, state: noCommitState(twins.git) },
      };
    };

    describe.each([
      { key: 'trailer.separators', block: SEPARATORS },
      { key: 'trailer.q.key', block: '[trailer "q"]\n\tkey\n' },
      { key: 'trailer.q.command', block: '[trailer "q"]\n\tcommand\n' },
      { key: 'trailer.q.cmd', block: '[trailer "q"]\n\tcmd\n' },
      { key: 'trailer.separators', block: `[trailer "q"]\n\tkey\n${SEPARATORS}` },
    ])('Given the config block $block', ({ key, block }) => {
      describe('When both tools pick with -x', () => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsWith('valueless', 's\n', (dir) => appendConfig(dir, block));
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const result = await refusalsOf(twins, key, ['-x', 'one'], () =>
            sut({ commits: ['one'], recordOrigin: true }),
          );

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe.each([
      {
        path: 'a sequence',
        args: ['-x', 'one', 'two'],
        input: { commits: ['one', 'two'], recordOrigin: true },
        prepare: unconfigured,
      },
      {
        path: 'a sequence that does not commit',
        args: ['-n', '-x', 'one', 'two'],
        input: { commits: ['one', 'two'], recordOrigin: true, noCommit: true },
        prepare: unconfigured,
      },
      {
        path: 'an untracked file in the way',
        args: ['-x', 'one'],
        input: { commits: ['one'], recordOrigin: true },
        prepare: (dir: string): void => writeWork(dir, 'n', 'untracked\n'),
      },
    ])('Given a valueless trailer.separators and $path', ({ args, input, prepare }) => {
      describe('When both tools pick with -x', () => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsWith('valueless-path', 's\n', (dir) => {
            appendConfig(dir, SEPARATORS);
            prepare(dir);
          });
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const result = await refusalsOf(twins, 'trailer.separators', args, () => sut(input));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe.each([
      {
        verb: '--skip',
        settle: (_dir: string): void => undefined,
        run: (repo: Repository) => repo.cherryPick.skip(),
      },
      {
        verb: '--continue',
        settle: resolveClash,
        run: (repo: Repository) => repo.cherryPick.continue(),
      },
    ])('Given a -x sequence stopped on a conflict', ({ verb, settle, run }) => {
      describe(`When trailer.separators loses its value and both tools run ${verb}`, () => {
        it('Then both refuse the key at the next pick and leave the same state', async () => {
          // Arrange
          const twins = twinsWith(`valueless${verb}`, 's\n', unconfigured);
          const repo = await open({ cwd: twins.ours });
          peerPick(twins.git, ['-x', 'cf', 'one']);
          await withFixedClock(() =>
            repo.cherryPick.run({ commits: ['cf', 'one'], recordOrigin: true }),
          );
          for (const dir of [twins.git, twins.ours]) {
            settle(dir);
            appendConfig(dir, SEPARATORS);
          }
          const sut = run;

          // Act
          const result = await refusalsOf(twins, 'trailer.separators', [verb], () => sut(repo));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe.each([
      {
        label: 'a valueless trailer.separators and no -x',
        block: SEPARATORS,
        args: ['one'],
        recordOrigin: false,
      },
      {
        label: 'a valueless where, ifexists and ifmissing, bare and under a token',
        block: `[trailer]\n${PLACEMENT}[trailer "Acked"]\n${PLACEMENT}`,
        args: ['-x', 'one'],
        recordOrigin: true,
      },
    ])('Given $label', ({ block, args, recordOrigin }) => {
      describe('When both tools pick', () => {
        it('Then both commit the same', async () => {
          // Arrange
          const twins = twinsWith('inert', 's\n', (dir) => appendConfig(dir, block));
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, args);
          await withFixedClock(() => sut({ commits: ['one'], recordOrigin }));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given a valueless trailer.separators and a merge commit', () => {
      describe('When both tools pick it with -x', () => {
        it('Then both refuse the merge first', async () => {
          // Arrange
          const twins = twinsWith('valueless-merge', 's\n', (dir) => {
            runGitSteps(dir, [
              ['checkout', '-q', '-b', 'joined', 'one'],
              ['merge', '-q', '--no-ff', '-s', 'ours', '-m', 'join', 'main'],
              ['checkout', '-q', 'main'],
            ]);
            appendConfig(dir, SEPARATORS);
          });
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, ['-x', 'joined']);
          const caught = await sut({ commits: ['joined'], recordOrigin: true }).catch(
            (error: unknown) => error,
          );

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('is a merge but no -m option was given');
          expect((caught as TsgitError).data.code).toBe('CHERRY_PICK_MERGE_NO_MAINLINE');
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given a -x sequence stopped on a conflict, then a valueless trailer.separators', () => {
      describe('When both tools abort', () => {
        it('Then both go back and leave the same state', async () => {
          // Arrange
          const twins = twinsWith('valueless-abort', 's\n', unconfigured);
          const repo = await open({ cwd: twins.ours });
          peerPick(twins.git, ['-x', 'cf', 'one']);
          await withFixedClock(() =>
            repo.cherryPick.run({ commits: ['cf', 'one'], recordOrigin: true }),
          );
          appendConfig(twins.git, SEPARATORS);
          appendConfig(twins.ours, SEPARATORS);
          const sut = repo.cherryPick.abort;

          // Act
          const peer = peerPick(twins.git, ['--abort']);
          await withFixedClock(() => sut());

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(noCommitState(twins.ours).sequencerDirectory).toBe(false);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given a valueless trailer.separators and a staged change', () => {
      describe('When both tools pick with -x', () => {
        it('Then both refuse the staged change first', async () => {
          // Arrange
          const twins = twinsWith('valueless-staged', 's\n', (dir) => {
            appendConfig(dir, SEPARATORS);
            writeWork(dir, 'staged', 'staged\n');
            runGitSteps(dir, [['add', 'staged']]);
          });
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, ['-x', 'one']);
          const caught = await sut({ commits: ['one'], recordOrigin: true }).catch(
            (error: unknown) => error,
          );

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).not.toContain('missing value');
          expect((caught as TsgitError).data).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const CLEANUP = '[commit]\n\tcleanup\n';
    type Twins = { readonly git: string; readonly ours: string };

    const appendBoth = (twins: Twins, block: string): void => {
      appendConfig(twins.git, block);
      appendConfig(twins.ours, block);
    };

    describe.each([
      { verb: 'a run', args: ['one'], input: { commits: ['one'] } },
      { verb: 'a no-commit run', args: ['-n', 'one'], input: { commits: ['one'], noCommit: true } },
      { verb: 'a range', args: ['cf..two'], input: { commits: ['cf..two'] } },
      { verb: 'a bad revision', args: ['nope'], input: { commits: ['nope'] } },
    ])('Given a valueless commit.cleanup and $verb', ({ verb, args, input }) => {
      describe('When both tools pick', () => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsWith(`cleanup ${verb}`, 's\n', unconfigured);
          appendBoth(twins, CLEANUP);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const result = await refusalsOf(twins, 'commit.cleanup', args, () => sut(input));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe.each([
      {
        label: 'a staged change',
        prepare: (dir: string): void => {
          writeWork(dir, 'staged', 'staged\n');
          runGitSteps(dir, [['add', 'staged']]);
        },
      },
      {
        label: 'a detached HEAD',
        prepare: (dir: string): void => {
          runGitSteps(dir, [['checkout', '-q', '--detach']]);
        },
      },
      {
        label: 'a valued entry after it',
        prepare: (dir: string): void => appendConfig(dir, '\tcleanup = strip\n'),
      },
      {
        label: 'a valued entry before it',
        prepare: (dir: string): void => {
          const config = path.join(dir, '.git', 'config');
          const valued = '[commit]\n\tcleanup = strip\n\tcleanup\n';
          writeFileSync(config, readFileSync(config, 'utf8').replace(CLEANUP, valued));
        },
      },
      {
        label: 'a bad merge.renames below it',
        prepare: (dir: string): void => appendConfig(dir, '[merge]\n\trenames = bogus\n'),
      },
      {
        label: 'a bad diff.renameLimit below it',
        prepare: (dir: string): void => appendConfig(dir, '[diff]\n\trenameLimit = abc\n'),
      },
      {
        label: 'a bad core.abbrev below it',
        prepare: (dir: string): void => appendConfig(dir, UNREADABLE),
      },
    ])('Given a valueless commit.cleanup and $label', ({ label, prepare }) => {
      describe('When both tools pick', () => {
        it('Then both refuse commit.cleanup and leave the same state', async () => {
          // Arrange
          const twins = twinsWith(`cleanup ${label}`, 's\n', (dir) => {
            appendConfig(dir, CLEANUP);
            prepare(dir);
          });
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const result = await refusalsOf(twins, 'commit.cleanup', ['one'], () =>
            sut({ commits: ['one'] }),
          );

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    describe.each([
      { key: 'diff.renamelimit', block: '[diff]\n\trenameLimit = abc\n' },
      { key: 'core.abbrev', block: UNREADABLE },
    ])('Given a bad $key above a valueless commit.cleanup', ({ key, block }) => {
      describe('When both tools pick', () => {
        it('Then both refuse the upper key and leave the same state', async () => {
          // Arrange
          const twins = twinsWith(`above ${key}`, 's\n', unconfigured);
          const clean = readFileSync(path.join(twins.git, '.git', 'config'));
          const cleanOurs = readFileSync(path.join(twins.ours, '.git', 'config'));
          appendBoth(twins, `${block}${CLEANUP}`);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, ['one']);
          const caught = await sut({ commits: ['one'] }).catch((error: unknown) => error);
          writeFileSync(path.join(twins.git, '.git', 'config'), clean);
          writeFileSync(path.join(twins.ours, '.git', 'config'), cleanOurs);

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain(`'${key}'`);
          expect(peer.stderr).not.toContain('commit.cleanup');
          expect((caught as TsgitError).data).toMatchObject({ key });
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    const RESUMES = [
      {
        verb: '--continue',
        settle: resolveClash,
        run: (repo: Repository) => repo.cherryPick.continue(),
      },
      {
        verb: '--skip',
        settle: (_dir: string): void => undefined,
        run: (repo: Repository) => repo.cherryPick.skip(),
      },
      {
        verb: '--abort',
        settle: (_dir: string): void => undefined,
        run: (repo: Repository) => repo.cherryPick.abort(),
      },
    ];

    describe.each([
      { stop: 'a stopped sequence', commits: ['cf', 'one'] },
      { stop: 'a lone stop', commits: ['cf'] },
    ])('Given $stop and a commit.cleanup that loses its value', ({ stop, commits }) => {
      describe.each(RESUMES)('When both tools run $verb', ({ verb, settle, run }) => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsWith(`cleanup ${stop} ${verb}`, 's\n', unconfigured);
          const repo = await open({ cwd: twins.ours });
          peerPick(twins.git, commits);
          await withFixedClock(() => repo.cherryPick.run({ commits }));
          settle(twins.git);
          settle(twins.ours);
          appendBoth(twins, CLEANUP);
          const sut = run;

          // Act
          const result = await refusalsOf(twins, 'commit.cleanup', [verb], () => sut(repo));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });

    const cleanupsOf = (words: ReadonlyArray<string>): string =>
      `[commit]\n${words.map((word) => `\tcleanup = ${word}\n`).join('')}`;

    describe.each([
      { words: ['strip', 'bogus'] },
      { words: ['strip', '""'] },
      { words: ['strip', 'default'] },
      { words: ['bogus', 'strip'] },
      { words: ['strip', 'verbatim'] },
    ])('Given commit.cleanup entries $words', ({ words }) => {
      describe('When both tools pick', () => {
        it('Then the last mode git knows cleans the message', async () => {
          // Arrange
          const twins = twinsWith(`words-${words.length}`, RAW_MESSAGE, unconfigured);
          appendBoth(twins, cleanupsOf(words));
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, ['one']);
          await withFixedClock(() => sut({ commits: ['one'] }));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(noCommitState(twins.ours)).toEqual(noCommitState(twins.git));
        });
      });
    });

    describe('Given commit.cleanup scissors, then a word git does not know', () => {
      describe('When both tools stop a sequence on a conflict', () => {
        it('Then the stored mode and the cut line are the same', async () => {
          // Arrange
          const twins = twinsWith('words-stop', RAW_MESSAGE, unconfigured);
          appendBoth(twins, cleanupsOf(['scissors', 'bogus']));
          const sut = stopBoth;

          // Act
          const { peer } = await sut(twins, false);

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer).toEqual([1]);
          expect(expected.state['sequencer/opts']).toContain('default-msg-cleanup = scissors\n');
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });
    });

    describe.each([
      { noCommit: false, flags: [], lines: '' },
      { noCommit: true, flags: ['-n'], lines: '\tno-commit = true\n' },
    ])('Given --allow-empty and -x with no-commit $noCommit', ({ noCommit, flags, lines }) => {
      describe('When both tools stop a sequence on a conflict', () => {
        it('Then sequencer/opts lists allow-empty first', async () => {
          // Arrange
          const twins = twinsWith('both-flags', RAW_MESSAGE, cleanupSetTo('strip'));
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, [...flags, '--allow-empty', '-x', 'cf', 'one']);
          await withFixedClock(() =>
            sut({ commits: ['cf', 'one'], noCommit, allowEmpty: true, recordOrigin: true }),
          );

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer.exitCode).toBe(1);
          expect(expected.state['sequencer/opts']).toBe(
            `[options]\n${lines}\tallow-empty = true\n\trecord-origin = true\n\tdefault-msg-cleanup = strip\n`,
          );
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });
    });

    describe.each([
      { label: '`;`', entries: '\tcommentChar = ";"\n', kept: '# h\n// sl\n' },
      {
        label: 'commentString last',
        entries: '\tcommentChar = ";"\n\tcommentString = //\n',
        kept: '# h\n; semi\n',
      },
      {
        label: 'commentChar last',
        entries: '\tcommentString = //\n\tcommentChar = ";"\n',
        kept: '# h\n// sl\n',
      },
      { label: 'auto', entries: '\tcommentChar = auto\n', kept: '; semi\n// sl\n' },
      { label: 'AUTO', entries: '\tcommentString = AUTO\n', kept: '; semi\n// sl\n' },
      {
        label: '`;` then auto',
        entries: '\tcommentChar = ";"\n\tcommentChar = auto\n',
        kept: '; semi\n// sl\n',
      },
    ])('Given commit.cleanup strip and the comment entries $label', ({ entries, kept }) => {
      describe('When both tools pick', () => {
        it('Then the same comment lines go', async () => {
          // Arrange
          const twins = twinsWith('comments', 's\n\n# h\n; semi\n// sl\n', cleanupSetTo('strip'));
          appendBoth(twins, `[core]\n${entries}`);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, ['one']);
          await withFixedClock(() => sut({ commits: ['one'] }));

          // Assert
          const expected = noCommitState(twins.git);
          expect(peer.exitCode).toBe(0);
          expect(expected.commit.endsWith(`\n\ns\n\n${kept}`)).toBe(true);
          expect(noCommitState(twins.ours)).toEqual(expected);
        });
      });
    });

    const HIDDEN_SUBJECT = '# a\ns  \n\n# c\nbody\n';

    const headLog = (dir: string): string =>
      readFileSync(path.join(dir, '.git', 'logs', 'HEAD'), 'utf8').replace(/^.*\t/gm, '');
    const picksLogged = (dir: string): ReadonlyArray<string> =>
      headLog(dir)
        .split('\n')
        .filter((line) => line.startsWith('cherry-pick:'));

    describe.each([
      {
        label: 'a single pick',
        args: ['one'],
        input: { commits: ['one'] },
        logged: 'cherry-pick: s\n',
      },
      {
        label: 'a sequence',
        args: ['one', 'two'],
        input: { commits: ['one', 'two'] },
        logged: 'cherry-pick: s\ncherry-pick: s\n',
      },
      {
        label: 'a pick that records its origin',
        args: ['-x', 'one'],
        input: { commits: ['one'], recordOrigin: true },
        logged: 'cherry-pick: s\n',
      },
    ])('Given commit.cleanup strip, a comment above the subject and $label', (row) => {
      describe('When both tools pick', () => {
        it('Then the reflog names the subject committed', async () => {
          // Arrange
          const twins = twinsWith('subject', HIDDEN_SUBJECT, cleanupSetTo('strip'));
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, row.args);
          await withFixedClock(() => sut(row.input));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(headLog(twins.git).endsWith(row.logged)).toBe(true);
          expect(headLog(twins.ours)).toBe(headLog(twins.git));
        });
      });
    });

    describe('Given an empty message and a pick that records its origin', () => {
      describe('When both tools pick', () => {
        it('Then the reflog names the -x line', async () => {
          // Arrange
          const twins = twinsWith('subject-empty', '', unconfigured);
          const repo = await open({ cwd: twins.ours });
          const sut = repo.cherryPick.run;

          // Act
          const peer = peerPick(twins.git, ['-x', 'one']);
          await withFixedClock(() => sut({ commits: ['one'], recordOrigin: true }));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(headLog(twins.git)).toContain('cherry-pick: (cherry picked from commit ');
          expect(headLog(twins.ours)).toBe(headLog(twins.git));
        });
      });
    });

    describe('Given a sequence stopped under strip and a comment above the next subject', () => {
      describe.each(RESUMES.filter(({ verb }) => verb !== '--abort'))(
        'When both tools run $verb',
        ({ verb, settle, run }) => {
          it('Then the reflog names the subject committed', async () => {
            // Arrange
            const twins = twinsWith(`subject${verb}`, HIDDEN_SUBJECT, cleanupSetTo('strip'));
            const { repo } = await stopBoth(twins, false);
            settle(twins.git);
            settle(twins.ours);
            const sut = run;

            // Act
            const peer = peerPick(twins.git, [verb]);
            await withFixedClock((): Promise<unknown> => sut(repo));

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(picksLogged(twins.git)).toEqual(['cherry-pick: s']);
            expect(picksLogged(twins.ours)).toEqual(picksLogged(twins.git));
          });
        },
      );
    });

    describe.each(RESUMES)('Given nothing in progress and a valueless key', ({ verb, run }) => {
      describe(`When both tools run ${verb}`, () => {
        it('Then both refuse the key and leave the same state', async () => {
          // Arrange
          const twins = twinsWith(`cleanup idle ${verb}`, 's\n', unconfigured);
          appendBoth(twins, CLEANUP);
          const repo = await open({ cwd: twins.ours });
          const sut = run;

          // Act
          const result = await refusalsOf(twins, 'commit.cleanup', [verb], () => sut(repo));

          // Assert
          expect(result.ours).toEqual(result.git);
        });
      });
    });
  },
);
