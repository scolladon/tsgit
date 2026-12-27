/**
 * Cross-tool interop — `worktree` add / list / move / remove. Builds a tsgit repo
 * with one commit, runs `repo.worktree.*`, and proves canonical git can read the
 * resulting on-disk state (`git -C <worktree> …` resolves tsgit's `.git` gitfile
 * → admin dir → commondir), with the admin bytes, branch ref + reflog, index, and
 * working tree matching. A canonical-git peer pins the cross-tool `add` /
 * dirty-`remove` refusals.
 *
 * @proves
 *   surface:        repo.worktree.add
 *   bucket:         cross-tool-interop
 *   unique:         worktree add/list/move/remove produce git-readable on-disk state
 *   interopSurface: worktree
 */
import { cp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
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
} from './interop-helpers.js';

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const COMMIT_ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: AUTHOR.name,
  GIT_AUTHOR_EMAIL: AUTHOR.email,
  GIT_AUTHOR_DATE: `${AUTHOR.timestamp} ${AUTHOR.timezoneOffset}`,
  GIT_COMMITTER_NAME: AUTHOR.name,
  GIT_COMMITTER_EMAIL: AUTHOR.email,
  GIT_COMMITTER_DATE: `${AUTHOR.timestamp} ${AUTHOR.timezoneOffset}`,
};

describe.skipIf(!GIT_AVAILABLE)('worktree interop', () => {
  let pair: PeerPair;
  let repo: Repository;
  // The realpath of the repo root — on macOS the tmpdir is symlinked
  // (/var → /private/var), and the node adapter confines by realpath, so the
  // worktree siblings must share the resolved prefix.
  let ours: string;
  const created: string[] = [];

  const sibling = (suffix: string): string => {
    const dir = `${ours}-${suffix}`;
    created.push(dir);
    return dir;
  };

  beforeEach(async () => {
    pair = await makePeerPair('worktree');
    ours = await realpath(pair.ours);
    repo = await openRepository({ cwd: ours });
    await repo.init();
    await writeFile(path.join(ours, 'a.txt'), 'hello\n');
    await repo.add(['a.txt']);
    await repo.commit({ message: 'seed commit', author: AUTHOR });
  });

  afterEach(async () => {
    await repo.dispose();
    await pair.dispose();
    for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const headOid = (): string => git(ours, 'rev-parse', 'HEAD').trim();

  describe('Given a repo with one commit', () => {
    describe('When worktree.add creates a new branch', () => {
      it('Then git reads the worktree and the admin bytes match', async () => {
        // Arrange
        const wt = sibling('wt');

        // Act
        const result = await repo.worktree.add({ path: wt, branch: 'wt' });

        // Assert — git resolves tsgit's gitfile → admin → commondir
        expect(git(wt, 'rev-parse', 'HEAD').trim()).toBe(headOid());
        expect(git(wt, 'symbolic-ref', 'HEAD').trim()).toBe('refs/heads/wt');
        expect(git(wt, 'ls-files', '--stage').trim()).toBe(git(ours, 'ls-files', '--stage').trim());
        expect(await readFile(path.join(wt, 'a.txt'), 'utf8')).toBe('hello\n');
        // admin pointer bytes
        const admin = path.join(ours, '.git', 'worktrees', result.id);
        expect(await readFile(path.join(admin, 'HEAD'), 'utf8')).toBe('ref: refs/heads/wt\n');
        expect(await readFile(path.join(admin, 'commondir'), 'utf8')).toBe('../..\n');
        expect(await readFile(path.join(admin, 'gitdir'), 'utf8')).toBe(`${wt}/.git\n`);
        expect(await readFile(path.join(wt, '.git'), 'utf8')).toBe(`gitdir: ${admin}\n`);
        // branch ref + reflog
        expect(git(ours, 'rev-parse', 'refs/heads/wt').trim()).toBe(headOid());
        expect(topReflogSubject(ours, 'refs/heads/wt')).toBe('branch: Created from HEAD');
      });
    });

    describe('When worktree.add --detach', () => {
      it('Then git reads a detached HEAD at the commit', async () => {
        // Arrange
        const wt = sibling('det');

        // Act
        await repo.worktree.add({ path: wt, detach: true });

        // Assert
        expect(git(wt, 'rev-parse', 'HEAD').trim()).toBe(headOid());
        expect(tryRunGit(['-C', wt, 'symbolic-ref', 'HEAD']).ok).toBe(false);
      });
    });

    describe('When worktree.list', () => {
      it('Then git worktree list reads the same worktrees', async () => {
        // Arrange
        const wt = sibling('wt');
        await repo.worktree.add({ path: wt, branch: 'wt' });

        // Act
        const result = await repo.worktree.list();

        // Assert
        expect(result.entries.map((e) => e.branch)).toEqual(['refs/heads/main', 'refs/heads/wt']);
        const porcelain = git(ours, 'worktree', 'list', '--porcelain');
        expect(porcelain).toContain(`worktree ${wt}`);
        expect(porcelain).toContain('branch refs/heads/wt');
      });
    });

    describe('When worktree.move', () => {
      it('Then git reads the relocated worktree and the admin gitdir is re-pointed', async () => {
        // Arrange
        const wt = sibling('wt');
        const moved = sibling('moved');
        const { id } = await repo.worktree.add({ path: wt });

        // Act
        await repo.worktree.move(wt, moved);

        // Assert
        expect(git(moved, 'rev-parse', 'HEAD').trim()).toBe(headOid());
        const admin = path.join(ours, '.git', 'worktrees', id);
        expect(await readFile(path.join(admin, 'gitdir'), 'utf8')).toBe(`${moved}/.git\n`);
      });
    });

    describe('When worktree.remove on a clean worktree', () => {
      it('Then the worktree and admin dir are gone and the branch remains', async () => {
        // Arrange
        const wt = sibling('wt');
        const { id } = await repo.worktree.add({ path: wt, branch: 'wt' });

        // Act
        await repo.worktree.remove(wt);

        // Assert
        await expect(readFile(path.join(wt, 'a.txt'), 'utf8')).rejects.toThrow();
        const admin = path.join(ours, '.git', 'worktrees', id);
        await expect(readFile(path.join(admin, 'HEAD'), 'utf8')).rejects.toThrow();
        expect(git(ours, 'rev-parse', 'refs/heads/wt').trim()).toBe(headOid());
      });
    });

    describe('When worktree.remove removes the last worktree', () => {
      it('Then neither tool leaves an empty worktrees directory', async () => {
        // Arrange
        const oursPath = sibling('last');
        await repo.worktree.add({ path: oursPath, detach: true });
        const peer = await realpath(pair.peer);
        const theirsPath = `${peer}-last`;
        created.push(theirsPath);
        runGit(['init', '-q', '-b', 'main', peer], { env: COMMIT_ENV });
        await writeFile(path.join(peer, 'a.txt'), 'x');
        runGit(['-C', peer, 'add', 'a.txt'], { env: COMMIT_ENV });
        runGit(['-C', peer, 'commit', '-q', '-m', 'c'], { env: COMMIT_ENV });
        runGit(['-C', peer, 'worktree', 'add', '-q', '--detach', theirsPath], { env: COMMIT_ENV });
        const sut = repo.worktree.remove;

        // Act
        await sut(oursPath);

        // Assert
        runGit(['-C', peer, 'worktree', 'remove', theirsPath], { env: COMMIT_ENV });
        const worktreesOf = async (dir: string) =>
          (await readdir(path.join(dir, '.git'))).includes('worktrees');
        expect(await worktreesOf(peer)).toBe(false);
        expect(await worktreesOf(ours)).toBe(false);
      });
    });

    describe.each(['true', 'false'])(
      'When worktree.list runs over ../B and ../a with core.ignoreCase = %s',
      (ignoreCase) => {
        it('Then the order is that of git worktree list', async () => {
          // Arrange
          git(ours, 'config', 'core.ignoreCase', ignoreCase);
          for (const suffix of ['B', 'a']) {
            await repo.worktree.add({ path: sibling(suffix), detach: true });
          }
          const fresh = await openRepository({ cwd: ours });
          const sut = fresh.worktree.list;

          // Act
          const result = await sut();
          await fresh.dispose();

          // Assert
          const listed = git(ours, 'worktree', 'list', '--porcelain')
            .split('\n')
            .filter((line) => line.startsWith('worktree '))
            .map((line) => line.slice('worktree '.length));
          expect(result.entries.map((entry) => entry.path)).toStrictEqual(listed);
        });
      },
    );

    describe('When worktree.remove on a dirty worktree', () => {
      it('Then tsgit and canonical git both refuse', async () => {
        // Arrange
        const wt = sibling('wt');
        await repo.worktree.add({ path: wt });
        await writeFile(path.join(wt, 'untracked.txt'), 'x');

        // Act
        const tsgitRefused = await repo.worktree
          .remove(wt)
          .then(() => false)
          .catch((err) => (err as { data?: { code?: string } }).data?.code === 'WORKTREE_DIRTY');

        // Assert
        expect(tsgitRefused).toBe(true);
        expect(tryRunGit(['-C', ours, 'worktree', 'remove', wt]).ok).toBe(false);
      });
    });
  });

  describe('Given stale and damaged worktree admin entries on both tools', () => {
    const OLD = new Date('2000-01-01T00:00:00Z');

    /** Registers worktrees under `root` with real git, then damages each the same way. */
    const stage = async (root: string, prefix: string): Promise<void> => {
      const admin = (id: string): string => path.join(root, '.git', 'worktrees', id);
      for (const id of ['live', 'empty', 'missing', 'old', 'fresh', 'locked']) {
        runGit(['-C', root, 'worktree', 'add', '-q', '--detach', path.join(prefix, id)]);
      }
      runGit(['-C', root, 'worktree', 'lock', path.join(prefix, 'locked')]);
      await writeFile(path.join(admin('empty'), 'gitdir'), '');
      await rm(path.join(admin('missing'), 'gitdir'));
      for (const id of ['old', 'fresh', 'locked'])
        await rm(path.join(prefix, id), { recursive: true });
      await utimes(path.join(admin('old'), 'index'), OLD, OLD);
      await utimes(path.join(admin('locked'), 'index'), OLD, OLD);
      await cp(admin('live'), admin('live-dup'), { recursive: true });
      await writeFile(path.join(root, '.git', 'worktrees', 'stray'), 'junk');
    };

    const entries = async (root: string): Promise<ReadonlyArray<string>> =>
      (await readdir(path.join(root, '.git', 'worktrees'))).sort();

    describe('When tsgit maintenance gc and git gc each run', () => {
      it('Then both keep exactly the same admin entries', async () => {
        // Arrange
        const peer = await realpath(pair.peer);
        runGit(['init', '-q', '-b', 'main', peer]);
        await writeFile(path.join(peer, 'a.txt'), 'hello\n');
        runGit(['-C', peer, 'add', 'a.txt'], { env: COMMIT_ENV });
        runGit(['-C', peer, 'commit', '-q', '-m', 'seed commit'], { env: COMMIT_ENV });
        await stage(ours, sibling('ours'));
        await stage(peer, sibling('peer'));

        // Act
        await repo.maintenance({ tasks: ['gc'] });
        runGit(['-C', peer, 'gc', '-q']);

        // Assert
        expect(await entries(ours)).toEqual(await entries(peer));
        expect(await entries(ours)).toEqual(['fresh', 'live', 'locked']);
      });
    });
  });

  describe('Given a previous checkout of branch side on each tool', () => {
    /** `side` at HEAD, checked out then left again — `@{-1}` names it. */
    const leaveSide = (dir: string): void => {
      const branch = git(dir, 'symbolic-ref', '--short', 'HEAD').trim();
      runGit(['-C', dir, 'branch', 'side']);
      runGit(['-C', dir, 'checkout', '-q', 'side']);
      runGit(['-C', dir, 'checkout', '-q', branch]);
    };

    describe.each(['-', '@{-1}'])('When worktree.add starts at %j', (commitish) => {
      it('Then the worktree is attached to side as git attaches it', async () => {
        // Arrange
        const peer = await realpath(pair.peer);
        runGit(['init', '-q', '-b', 'main', peer]);
        runGit(['-C', peer, 'commit', '-q', '--allow-empty', '-m', 'seed'], { env: COMMIT_ENV });
        leaveSide(peer);
        leaveSide(ours);
        const peerWt = sibling('peer-prior');
        runGit(['-C', peer, 'worktree', 'add', '-q', peerWt, commitish]);
        const wt = sibling('prior');
        const sut = await openRepository({ cwd: ours });

        // Act
        const result = await sut.worktree.add({ path: wt, commitish });
        await sut.dispose();

        // Assert
        expect(git(wt, 'symbolic-ref', 'HEAD').trim()).toBe(
          git(peerWt, 'symbolic-ref', 'HEAD').trim(),
        );
        expect(result).toMatchObject({ branch: 'refs/heads/side', detached: false });
      });
    });
  });

  describe('Given a reftable repository on each tool', () => {
    const TABLE_NAME = /0x[0-9a-f]{12}-0x[0-9a-f]{12}-[0-9a-f]{8}\.ref$/;

    const reftableRepo = (dir: string): void => {
      runGit(['init', '-q', '-b', 'main', '--ref-format=reftable', dir]);
      runGit(['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'seed'], { env: COMMIT_ENV });
    };

    /** Admin-dir listing, directories suffixed `/`, reftable table names normalised. */
    const adminListing = async (admin: string): Promise<ReadonlyArray<string>> =>
      (await readdir(admin, { recursive: true, withFileTypes: true }))
        .map((entry) => {
          const rel = path.relative(admin, path.join(entry.parentPath, entry.name));
          return `${rel.replace(TABLE_NAME, '<table>.ref')}${entry.isDirectory() ? '/' : ''}`;
        })
        .sort();

    describe('When tsgit worktree.add creates the linked worktree', () => {
      it('Then git operates in it and the admin dir matches git', async () => {
        // Arrange
        const peer = sibling('rt-peer');
        const tsRoot = sibling('rt-ours');
        reftableRepo(peer);
        reftableRepo(tsRoot);
        runGit(['-C', peer, 'worktree', 'add', '-q', `${peer}-wt`]);
        created.push(`${peer}-wt`);
        const wt = sibling('rt-ours-wt');
        const sut = await openRepository({ cwd: tsRoot });

        // Act
        await sut.worktree.add({ path: wt });
        await sut.dispose();

        // Assert
        const ourAdmin = path.join(tsRoot, '.git', 'worktrees', path.basename(wt));
        const peerAdmin = path.join(peer, '.git', 'worktrees', `${path.basename(peer)}-wt`);
        expect(await adminListing(ourAdmin)).toEqual(await adminListing(peerAdmin));
        for (const stub of ['HEAD', 'refs/heads']) {
          expect(await readFile(path.join(ourAdmin, stub))).toEqual(
            await readFile(path.join(peerAdmin, stub)),
          );
        }
        expect(git(wt, 'rev-parse', 'HEAD').trim()).toBe(git(tsRoot, 'rev-parse', 'HEAD').trim());
        expect(git(wt, 'status', '--porcelain')).toBe('');
        runGit(['-C', wt, 'commit', '-q', '--allow-empty', '-m', 'in wt'], { env: COMMIT_ENV });
        expect(
          git(tsRoot, 'log', '-1', '--format=%s', `refs/heads/${path.basename(wt)}`).trim(),
        ).toBe('in wt');
      });
    });
  });

  describe('Given a canonical-git peer', () => {
    describe('When add targets a branch already checked out', () => {
      it('Then both tools refuse', async () => {
        // Arrange — peer is a plain git repo with a checked-out branch
        runGit(['init', '-q', '-b', 'main', pair.peer]);
        await writeFile(path.join(pair.peer, 'a.txt'), 'hello\n');
        runGit(['-C', pair.peer, 'add', 'a.txt'], { env: COMMIT_ENV });
        runGit(['-C', pair.peer, 'commit', '-m', 'seed commit'], { env: COMMIT_ENV });
        const peerWt = `${pair.peer}-wt`;
        created.push(peerWt);

        // Act
        const gitRefused = !tryRunGit(['-C', pair.peer, 'worktree', 'add', peerWt, 'main']).ok;
        const tsgitRefused = await repo.worktree
          .add({ path: sibling('main-wt'), commitish: 'main' })
          .then(() => false)
          .catch(
            (err) => (err as { data?: { code?: string } }).data?.code === 'BRANCH_CHECKED_OUT',
          );

        // Assert
        expect(gitRefused).toBe(true);
        expect(tsgitRefused).toBe(true);
      });
    });

    describe('When add force-creates a branch another worktree already holds', () => {
      it('Then both refuse the branch rewrite even though force was asked for', async () => {
        // Arrange — force lets a held branch be CHECKED OUT again, but never
        // lets the branch itself be moved out from under its holder.
        runGit(['init', '-q', '-b', 'main', pair.peer]);
        await writeFile(path.join(pair.peer, 'a.txt'), 'hello\n');
        runGit(['-C', pair.peer, 'add', 'a.txt'], { env: COMMIT_ENV });
        runGit(['-C', pair.peer, 'commit', '-m', 'seed commit'], { env: COMMIT_ENV });
        const peerHolder = `${pair.peer}-holder`;
        created.push(peerHolder);
        runGit(['-C', pair.peer, 'worktree', 'add', '-q', peerHolder, '-b', 'held']);
        const holder = sibling('holder');
        await repo.worktree.add({ path: holder, branch: 'held' });

        // Act
        const gitOutput = tryRunGit([
          '-C',
          pair.peer,
          'worktree',
          'add',
          '--force',
          '-B',
          'held',
          `${pair.peer}-second`,
        ]);
        const tsgitCode = await repo.worktree
          .add({ path: sibling('second'), branch: 'held', force: true })
          .then(() => undefined)
          .catch((err) => (err as { data?: { code?: string } }).data?.code);

        // Assert
        expect(gitOutput.stderr).toContain(
          "cannot force update the branch 'held' used by worktree",
        );
        expect(tsgitCode).toBe('BRANCH_CHECKED_OUT');
        expect(git(holder, 'rev-parse', 'refs/heads/held').trim()).toBe(headOid());
      });
    });
  });
});
