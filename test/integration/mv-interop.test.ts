/**
 * Cross-tool interop — `mv` porcelain. Drives `repo.mv` through the
 * `openRepository` facade and the same move via canonical `git mv` on a peer
 * repo seeded identically, then asserts the resulting index (`git ls-files
 * --stage`), tree (`git write-tree`), and working tree agree. This is the
 * faithfulness proof that the mv *orchestration* matches git — which the
 * cross-adapter parity golden (tsgit-computed) cannot vouch for.
 *
 * @proves
 *   surface:        mv
 *   bucket:         cross-tool-interop
 *   unique:         mv porcelain index+tree state matches canonical git mv
 *   interopSurface: mv
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  lsStage,
  makePeerPair,
  mvVerboseLines,
  type PeerPair,
  runGit,
  tryRunGit,
  tryRunGitWithExit,
  writeTreeOf,
} from './interop-helpers.js';

interface SeedFile {
  readonly path: string;
  readonly content: string;
}

interface StateSnapshot {
  readonly stage: string;
  readonly tree: string;
}

const pathExists = async (dir: string, rel: string): Promise<boolean> => {
  try {
    await stat(path.join(dir, rel));
    return true;
  } catch {
    return false;
  }
};

const GIT_DIE_HEAD = 200;

const removedFile =
  (rel: string) =>
  (dir: string): Promise<void> =>
    rm(path.join(dir, rel));

const directoryAtFile =
  (rel: string) =>
  async (dir: string): Promise<void> => {
    await rm(path.join(dir, rel));
    await mkdir(path.join(dir, rel));
    await writeFile(path.join(dir, rel, 'inside'), 'inside\n');
  };

const unmergedFile =
  (rel: string) =>
  async (dir: string): Promise<void> => {
    const oid = runGit(['-C', dir, 'rev-parse', `:${rel}`]).trim();
    const stages = [1, 2, 3].map((stage) => `100644 ${oid} ${stage}\t${rel}`);
    const input = [`0 ${'0'.repeat(40)}\t${rel}`, ...stages, ''].join('\n');
    const run = tryRunGitWithExit(['-C', dir, 'update-index', '--index-info'], { input });
    expect(run.exitCode).toBe(0);
  };

describe.skipIf(!GIT_AVAILABLE)('mv porcelain interop', () => {
  let pair: PeerPair;
  let repo: Repository;

  beforeEach(async () => {
    pair = await makePeerPair('mv');
    runGit(['init', '-q', '-b', 'main', pair.peer]);
    repo = await openRepository({ cwd: pair.ours });
    await repo.init();
  });

  afterEach(async () => {
    await repo.dispose();
    await pair.dispose();
  });

  const writeBoth = async (file: SeedFile): Promise<void> => {
    const parent = path.dirname(file.path);
    if (parent !== '.') {
      await mkdir(path.join(pair.peer, parent), { recursive: true });
      await mkdir(path.join(pair.ours, parent), { recursive: true });
    }
    await writeFile(path.join(pair.peer, file.path), file.content);
    await writeFile(path.join(pair.ours, file.path), file.content);
  };

  const seed = async (files: ReadonlyArray<SeedFile>): Promise<void> => {
    for (const file of files) await writeBoth(file);
    const paths = files.map((file) => file.path);
    runGit(['-C', pair.peer, 'add', ...paths]);
    await repo.add(paths);
  };

  const snapshot = (dir: string): StateSnapshot => ({
    stage: lsStage(dir),
    tree: writeTreeOf(dir),
  });

  describe.each([
    { label: 'a tracked directory', files: ['dir/a'], source: 'dir/' },
    { label: 'a tracked file', files: ['file'], source: 'file/' },
  ])('Given $label written with a trailing slash', ({ files, source }) => {
    describe('When git mv and repo.mv move it to x', () => {
      it('Then both strip the slash, move it and agree on the index and tree', async () => {
        // Arrange
        await seed(files.map((file) => ({ path: file, content: 'x\n' })));
        const sut = repo;

        // Act
        runGit(['-C', pair.peer, 'mv', source, 'x']);
        await sut.mv([source], 'x');

        // Assert
        const peer = snapshot(pair.peer);
        const ours = snapshot(pair.ours);
        expect(ours.stage).toBe(peer.stage);
        expect(ours.tree).toBe(peer.tree);
      });
    });
  });

  const seedDrifted = async (
    files: ReadonlyArray<string>,
    drift: (dir: string) => Promise<void>,
  ): Promise<void> => {
    await seed(files.map((file) => ({ path: file, content: `${file}\n` })));
    for (const dir of [pair.peer, pair.ours]) await drift(dir);
  };

  describe.each([
    {
      label: 'a member of the source gone from disk (row G1)',
      files: ['keep/x', 'keep/y'],
      drift: removedFile('keep/x'),
      gitArgs: ['keep', 'e'],
      sources: ['keep'],
      destination: 'e',
      options: {},
      fatal: 'bad source, source=keep/x, destination=e/x',
      named: { source: 'keep/x', destination: 'e/x' },
    },
    {
      label: 'a member of the source gone from disk, in a dry run (row G1)',
      files: ['keep/x', 'keep/y'],
      drift: removedFile('keep/x'),
      gitArgs: ['-n', 'keep', 'e'],
      sources: ['keep'],
      destination: 'e',
      options: { dryRun: true },
      fatal: 'bad source, source=keep/x, destination=e/x',
      named: { source: 'keep/x', destination: 'e/x' },
    },
    {
      label: 'a directory standing at a tracked member, errors skipped (row Z1)',
      files: ['d/f', 'd/g'],
      drift: directoryAtFile('d/f'),
      gitArgs: ['-k', 'd', 'e'],
      sources: ['d'],
      destination: 'e',
      options: { skipErrors: true },
      fatal: 'Directory d/f is in index and no submodule?',
      named: { source: 'd/f', destination: 'e/f' },
    },
    {
      label: 'a directory standing at the tracked source, errors skipped (row Z1)',
      files: ['a', 'other'],
      drift: directoryAtFile('a'),
      gitArgs: ['-k', 'a', 'b'],
      sources: ['a'],
      destination: 'b',
      options: { skipErrors: true },
      fatal: 'Directory a is in index and no submodule?',
      named: { source: 'a', destination: 'b' },
    },
    {
      label: 'a conflicted member before an absent source (row O)',
      files: ['d/f', 'd/g', 'keep/k'],
      drift: unmergedFile('d/f'),
      gitArgs: ['d', 'nosuch', 'keep'],
      sources: ['d', 'nosuch'],
      destination: 'keep',
      options: {},
      fatal: 'bad source, source=nosuch, destination=keep/nosuch',
      named: { source: 'nosuch', destination: 'keep/nosuch' },
    },
  ])('Given $label', (row) => {
    describe('When git mv and repo.mv run it', () => {
      it('Then both refuse naming the same path and change nothing', async () => {
        // Arrange
        await seedDrifted(row.files, row.drift);
        const stageBefore = lsStage(pair.ours);
        const diskBefore = await diskEntries(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', ...row.gitArgs]);
        const data = await outcomeOf(() => repo.mv(row.sources, row.destination, row.options));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain(`fatal: ${row.fatal}`);
        expect(data).toMatchObject({ code: 'MV_BAD_SOURCE', ...row.named });
        expect(lsStage(pair.ours)).toBe(stageBefore);
        expect(lsStage(pair.peer)).toBe(stageBefore);
        expect(await diskEntries(pair.ours)).toEqual(diskBefore);
        expect(await diskEntries(pair.peer)).toEqual(diskBefore);
      });
    });
  });

  describe('Given a member of the source gone from disk, errors skipped (row G1)', () => {
    describe('When git mv -k and repo.mv rename the directory', () => {
      it('Then both move the rest and keep the absent member in the index', async () => {
        // Arrange
        await seedDrifted(['keep/x', 'keep/y'], removedFile('keep/x'));

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'keep', 'e']);
        const result = await repo.mv(['keep'], 'e', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([{ from: 'keep/y', to: 'e/y' }]);
        expect(result.skipped).toEqual([{ source: 'keep/x', reason: 'bad-source' }]);
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        expect(await diskEntries(pair.ours)).toEqual(await diskEntries(pair.peer));
      });
    });
  });

  describe('Given a directory at the tracked source and a destination on disk (row Z1)', () => {
    describe('When git mv and repo.mv run it', () => {
      it('Then both refuse it as an existing destination and change nothing', async () => {
        // Arrange
        await seedDrifted(['a', 'keep/x'], directoryAtFile('a'));
        const stageBefore = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'a', 'keep/x']);
        const data = await outcomeOf(() => repo.mv(['a'], 'keep/x'));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(data).toMatchObject({ code: 'MV_DESTINATION_EXISTS', source: 'a' });
        expect(gitRun.stderr).toContain(fatalLine('destination already exists', data));
        expect(lsStage(pair.ours)).toBe(stageBefore);
        expect(lsStage(pair.peer)).toBe(stageBefore);
      });
    });
  });

  describe('Given a tracked directory and an absent destination with a final slash (row F5)', () => {
    describe('When git mv and repo.mv run it', () => {
      it('Then both rename the directory to it', async () => {
        // Arrange
        await seed([
          { path: 'keep/x', content: 'x\n' },
          { path: 'keep/y', content: 'y\n' },
        ]);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'keep', 'fresh/']);
        const result = await repo.mv(['keep'], 'fresh/');

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([
          { from: 'keep/x', to: 'fresh/x' },
          { from: 'keep/y', to: 'fresh/y' },
        ]);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await diskEntries(pair.ours)).toEqual(await diskEntries(pair.peer));
      });
    });
  });

  describe('Given a tracked directory and a destination whose parent is missing (row F6)', () => {
    const tracked = [
      { path: 'keep/x', content: 'x\n' },
      { path: 'keep/y', content: 'y\n' },
    ];

    describe('When git mv -k and repo.mv skip errors renaming it', () => {
      it('Then both move it in the index, delete it and leave nothing at the destination', async () => {
        // Arrange
        await seed(tracked);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'keep', 'zz/y']);
        const result = await repo.mv(['keep'], 'zz/y', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([
          { from: 'keep/x', to: 'zz/y/x' },
          { from: 'keep/y', to: 'zz/y/y' },
        ]);
        expect(result.skipped).toEqual([{ source: 'keep', reason: 'rename-failed' }]);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await diskEntries(pair.ours)).toEqual([]);
        expect(await diskEntries(pair.peer)).toEqual([]);
      });
    });

    describe('When git mv -n and repo.mv dry-run it', () => {
      it('Then both answer the move and change nothing', async () => {
        // Arrange
        await seed(tracked);
        const stageBefore = lsStage(pair.ours);
        const diskBefore = await diskEntries(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-n', 'keep', 'zz/y']);
        const result = await repo.mv(['keep'], 'zz/y', { dryRun: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([
          { from: 'keep/x', to: 'zz/y/x' },
          { from: 'keep/y', to: 'zz/y/y' },
        ]);
        expect(lsStage(pair.ours)).toBe(stageBefore);
        expect(lsStage(pair.peer)).toBe(stageBefore);
        expect(await diskEntries(pair.ours)).toEqual(diskBefore);
        expect(await diskEntries(pair.peer)).toEqual(diskBefore);
      });
    });
  });

  const seedNamed = async (files: ReadonlyArray<string>): Promise<void> =>
    seed(files.map((file) => ({ path: file, content: `${file}\n` })));

  const stagedIdOf = (dir: string, file: string): string =>
    runGit(['-C', dir, 'rev-parse', `:${file}`]);

  const expectTwins = async (): Promise<void> => {
    expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
    expect(await diskEntries(pair.ours)).toEqual(await diskEntries(pair.peer));
  };

  describe('Given two files bound for one target, errors skipped (row J1)', () => {
    describe('When git mv -k and repo.mv run it', () => {
      it('Then both move the first and skip the second', async () => {
        // Arrange
        await seedNamed(['a', 'x/a', 'keep/k']);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'a', 'x/a', 'keep']);
        const result = await repo.mv(['a', 'x/a'], 'keep', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([{ from: 'a', to: 'keep/a' }]);
        expect(result.skipped).toEqual([{ source: 'x/a', reason: 'multiple-sources-same-target' }]);
        await expectTwins();
      });
    });

    describe('When git mv -f and repo.mv with force run it', () => {
      it('Then both refuse naming the second file and move nothing', async () => {
        // Arrange
        await seedNamed(['a', 'x/a', 'keep/k']);
        const stageBefore = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-f', 'a', 'x/a', 'keep']);
        const data = await outcomeOf(() => repo.mv(['a', 'x/a'], 'keep', { force: true }));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain(
          fatalLine('multiple sources for the same target', {
            source: 'x/a',
            destination: 'keep/a',
          }),
        );
        expect(data).toEqual({
          code: 'MV_MULTIPLE_SOURCES_SAME_TARGET',
          source: 'x/a',
          destination: 'keep/a',
        });
        expect(lsStage(pair.ours)).toBe(stageBefore);
        await expectTwins();
      });
    });
  });

  describe('Given two files bound for one target that a file holds (row J1f)', () => {
    const files = ['a', 'x/a', 'keep/a'];

    describe.each([
      { flags: ['-f'], options: { force: true } },
      { flags: ['-f', '-k'], options: { force: true, skipErrors: true } },
    ])('When git mv $flags and repo.mv run it', ({ flags, options }) => {
      it('Then in both the second overwrites the first', async () => {
        // Arrange
        await seedNamed(files);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', ...flags, 'a', 'x/a', 'keep']);
        const result = await repo.mv(['a', 'x/a'], 'keep', options);

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result).toEqual({
          moved: [
            { from: 'a', to: 'keep/a' },
            { from: 'x/a', to: 'keep/a' },
          ],
          skipped: [],
        });
        expect(await readFile(path.join(pair.peer, 'keep/a'), 'utf8')).toBe('x/a\n');
        await expectTwins();
      });
    });

    describe('When both run it with the second file edited to the text of the first', () => {
      it('Then both indexes keep what the second had staged', async () => {
        // Arrange
        await seedNamed(files);
        for (const dir of [pair.ours, pair.peer]) await writeFile(path.join(dir, 'x/a'), 'a\n');
        const staged = stagedIdOf(pair.ours, 'x/a');

        // Act
        runGit(['-C', pair.peer, 'mv', '-f', 'a', 'x/a', 'keep']);
        await repo.mv(['a', 'x/a'], 'keep', { force: true });

        // Assert
        expect(stagedIdOf(pair.ours, 'keep/a')).toBe(staged);
        await expectTwins();
      });
    });

    describe('When git mv -k and repo.mv with skipErrors run it', () => {
      it('Then both skip the two files and move nothing', async () => {
        // Arrange
        await seedNamed(files);
        const stageBefore = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'a', 'x/a', 'keep']);
        const result = await repo.mv(['a', 'x/a'], 'keep', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.skipped).toEqual([
          { source: 'a', reason: 'destination-exists' },
          { source: 'x/a', reason: 'destination-exists' },
        ]);
        expect(lsStage(pair.ours)).toBe(stageBefore);
        await expectTwins();
      });
    });
  });

  describe('Given two files, the target of the second a directory (row E5)', () => {
    const files = ['a', 'b', 'keep/b/f'];

    describe.each([
      { flags: ['-f'], options: { force: true } },
      { flags: ['-f', '-n'], options: { force: true, dryRun: true } },
    ])('When git mv $flags and repo.mv run it', ({ flags, options }) => {
      it('Then both refuse naming the second file and move nothing', async () => {
        // Arrange
        await seedNamed(files);
        const stageBefore = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', ...flags, 'a', 'b', 'keep']);
        const data = await outcomeOf(() => repo.mv(['a', 'b'], 'keep', options));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain(
          fatalLine('Cannot overwrite', { source: 'b', destination: 'keep/b' }),
        );
        expect(data).toEqual({
          code: 'MV_DESTINATION_EXISTS',
          source: 'b',
          destination: 'keep/b',
        });
        expect(lsStage(pair.ours)).toBe(stageBefore);
        await expectTwins();
      });
    });

    describe('When git mv -f -k and repo.mv run it', () => {
      it('Then both move the first and skip the second', async () => {
        // Arrange
        await seedNamed(files);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-f', '-k', 'a', 'b', 'keep']);
        const result = await repo.mv(['a', 'b'], 'keep', { force: true, skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result).toEqual({
          moved: [{ from: 'a', to: 'keep/a' }],
          skipped: [{ source: 'b', reason: 'destination-exists' }],
        });
        await expectTwins();
      });
    });
  });

  describe('Given two directories without a common name for one target (row J2)', () => {
    const files = ['z/a', 'x/z/b', 'keep/k'];

    describe('When git mv and repo.mv run it', () => {
      it('Then both rename the first, refuse the second and leave the index', async () => {
        // Arrange
        await seedNamed(files);
        const stageBefore = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'z', 'x/z', 'keep']);
        const data = await outcomeOf(() => repo.mv(['z', 'x/z'], 'keep'));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain("fatal: renaming 'x/z' to 'keep/z' failed");
        expect(data).toEqual({ code: 'DIRECTORY_NOT_EMPTY', path: 'x/z' });
        expect(lsStage(pair.ours)).toBe(stageBefore);
        expect(lsStage(pair.peer)).toBe(stageBefore);
        expect(await diskEntries(pair.ours)).toEqual(await diskEntries(pair.peer));
      });
    });

    describe('When git mv -k and repo.mv skip errors running it', () => {
      it('Then both move every member in the index and delete the second directory', async () => {
        // Arrange
        await seedNamed(files);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'z', 'x/z', 'keep']);
        const result = await repo.mv(['z', 'x/z'], 'keep', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([
          { from: 'x/z/b', to: 'keep/z/b' },
          { from: 'z/a', to: 'keep/z/a' },
        ]);
        expect(result.skipped).toEqual([{ source: 'x/z', reason: 'rename-failed' }]);
        await expectTwins();
      });
    });
  });

  describe('Given two directories with a common name for one target (row U2)', () => {
    const files = ['z/a', 'x/z/a', 'keep/k'];

    describe('When git mv and repo.mv run it', () => {
      it('Then both refuse naming the member of the second and move nothing', async () => {
        // Arrange
        await seedNamed(files);
        const stageBefore = lsStage(pair.ours);
        const diskBefore = await diskEntries(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'z', 'x/z', 'keep']);
        const data = await outcomeOf(() => repo.mv(['z', 'x/z'], 'keep'));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain(
          fatalLine('multiple sources for the same target', {
            source: 'x/z/a',
            destination: 'keep/z/a',
          }),
        );
        expect(data).toEqual({
          code: 'MV_MULTIPLE_SOURCES_SAME_TARGET',
          source: 'x/z/a',
          destination: 'keep/z/a',
        });
        expect(lsStage(pair.ours)).toBe(stageBefore);
        expect(lsStage(pair.peer)).toBe(stageBefore);
        expect(await diskEntries(pair.ours)).toEqual(diskBefore);
        expect(await diskEntries(pair.peer)).toEqual(diskBefore);
      });
    });

    describe('When git mv -k and repo.mv skip errors running it', () => {
      it('Then both move the first and keep the member of the second', async () => {
        // Arrange
        await seedNamed(files);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'z', 'x/z', 'keep']);
        const result = await repo.mv(['z', 'x/z'], 'keep', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([{ from: 'z/a', to: 'keep/z/a' }]);
        expect(result.skipped).toEqual([
          { source: 'x/z/a', reason: 'multiple-sources-same-target' },
          { source: 'x/z', reason: 'rename-failed' },
        ]);
        await expectTwins();
      });
    });
  });

  describe.each([
    { label: 'a destination whose parent is missing (row L1)', destination: 'zz/y' },
    { label: 'an absent destination with a final slash (row L1)', destination: 'fresh/' },
  ])('Given a file and $label, errors skipped', ({ destination }) => {
    describe('When git mv -k and repo.mv run it', () => {
      it('Then both skip the file and change nothing', async () => {
        // Arrange
        await seedNamed(['a']);
        const stageBefore = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'a', destination]);
        const result = await repo.mv(['a'], destination, { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([]);
        expect(result.skipped).toEqual([{ source: 'a', reason: 'destination-directory-missing' }]);
        expect(lsStage(pair.ours)).toBe(stageBefore);
        await expectTwins();
      });
    });
  });

  describe.each([
    {
      label: 'an absent source and an absent destination with a final slash (row Y10)',
      args: ['nosuch', 'fresh/'],
      sources: ['nosuch'],
      destination: 'fresh/',
      fatal: 'bad source, source=nosuch, destination=fresh/',
      named: { code: 'MV_BAD_SOURCE', source: 'nosuch', destination: 'fresh/' },
    },
    {
      label: 'two sources and an absent destination with a final slash (row X1)',
      args: ['a', 'd', 'fresh/'],
      sources: ['a', 'd'],
      destination: 'fresh/',
      fatal: "destination 'fresh/' is not a directory",
      named: { code: 'MV_DESTINATION_NOT_DIRECTORY', destination: 'fresh/' },
    },
    {
      label: 'a directory moved onto a file written with a final slash (row F5)',
      args: ['d', 'a/'],
      sources: ['d'],
      destination: 'a/',
      fatal: 'destination already exists, source=d, destination=a',
      named: { code: 'MV_DESTINATION_EXISTS', source: 'd', destination: 'a' },
    },
    {
      label: 'a file moved onto its own name with a final slash (row F5)',
      args: ['a', 'a/'],
      sources: ['a'],
      destination: 'a/',
      fatal: 'can not move directory into itself, source=a, destination=a/',
      named: { code: 'MV_INTO_SELF', source: 'a', destination: 'a/' },
    },
  ])('Given $label', (row) => {
    describe('When git mv and repo.mv run it', () => {
      it('Then both refuse it the same way and change nothing', async () => {
        // Arrange
        await seed([
          { path: 'a', content: 'a\n' },
          { path: 'd/f', content: 'f\n' },
        ]);
        const stageBefore = lsStage(pair.ours);
        const diskBefore = await diskEntries(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', ...row.args]);
        const data = await outcomeOf(() => repo.mv(row.sources, row.destination));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain(`fatal: ${row.fatal}`);
        expect(data).toMatchObject(row.named);
        expect(lsStage(pair.ours)).toBe(stageBefore);
        expect(lsStage(pair.peer)).toBe(stageBefore);
        expect(await diskEntries(pair.ours)).toEqual(diskBefore);
        expect(await diskEntries(pair.peer)).toEqual(diskBefore);
      });
    });
  });

  describe.each([
    { label: 'merged', drift: removedFile('c') },
    {
      label: 'unmerged',
      drift: async (dir: string): Promise<void> => {
        await unmergedFile('c')(dir);
        await removedFile('c')(dir);
      },
    },
  ])('Given a $label tracked target absent from disk (row K1)', ({ drift }) => {
    describe('When git mv and repo.mv move a file onto it without force', () => {
      it('Then both move it and leave it alone at the target', async () => {
        // Arrange
        await seedDrifted(['a', 'c'], drift);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'a', 'c']);
        const result = await repo.mv(['a'], 'c');

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.moved).toEqual([{ from: 'a', to: 'c' }]);
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        expect(await diskEntries(pair.ours)).toEqual(await diskEntries(pair.peer));
      });
    });
  });

  describe('Given a tracked file staged in both repos', () => {
    describe('When repo.mv renames it and git mv renames the peer', () => {
      it('Then the index, tree, and working tree match canonical git', async () => {
        // Arrange
        await seed([{ path: 'a.txt', content: 'hello\n' }]);

        // Act
        const moved = await repo.mv(['a.txt'], 'renamed.txt');
        runGit(['-C', pair.peer, 'mv', 'a.txt', 'renamed.txt']);
        const result = snapshot(pair.ours);

        // Assert
        const peer = snapshot(pair.peer);
        expect(result.stage).toBe(peer.stage);
        expect(result.tree).toBe(peer.tree);
        expect(moved.moved).toEqual([{ from: 'a.txt', to: 'renamed.txt' }]);
        await expect(readFile(path.join(pair.ours, 'renamed.txt'), 'utf8')).resolves.toBe(
          'hello\n',
        );
        await expect(pathExists(pair.ours, 'a.txt')).resolves.toBe(false);
      });
    });
  });

  describe('Given a tracked file and an existing tracked directory', () => {
    describe('When repo.mv moves the file into the directory like git mv', () => {
      it('Then the file reparents to dir/<basename> identically to git', async () => {
        // Arrange
        await seed([
          { path: 'b.txt', content: 'bee\n' },
          { path: 'dir/keep.txt', content: 'keep\n' },
        ]);

        // Act
        const moved = await repo.mv(['b.txt'], 'dir');
        runGit(['-C', pair.peer, 'mv', 'b.txt', 'dir']);
        const result = snapshot(pair.ours);

        // Assert
        const peer = snapshot(pair.peer);
        expect(result.stage).toBe(peer.stage);
        expect(result.tree).toBe(peer.tree);
        expect(moved.moved).toEqual([{ from: 'b.txt', to: 'dir/b.txt' }]);
        await expect(pathExists(pair.ours, 'dir/b.txt')).resolves.toBe(true);
      });
    });
  });

  describe('Given a tracked subtree staged in both repos', () => {
    describe('When repo.mv renames the directory like git mv', () => {
      it('Then every entry reparents identically to git', async () => {
        // Arrange
        await seed([
          { path: 'old/one.txt', content: '1\n' },
          { path: 'old/nested/two.txt', content: '2\n' },
        ]);

        // Act
        await repo.mv(['old'], 'new');
        runGit(['-C', pair.peer, 'mv', 'old', 'new']);
        const result = snapshot(pair.ours);

        // Assert
        const peer = snapshot(pair.peer);
        expect(result.stage).toBe(peer.stage);
        expect(result.tree).toBe(peer.tree);
        await expect(pathExists(pair.ours, 'new/nested/two.txt')).resolves.toBe(true);
        await expect(pathExists(pair.ours, 'old')).resolves.toBe(false);
      });
    });
  });

  describe('Given two tracked files', () => {
    describe('When repo.mv -f overwrites one with the other like git mv -f', () => {
      it('Then the destination carries the source blob identically to git', async () => {
        // Arrange
        await seed([
          { path: 'a.txt', content: 'source\n' },
          { path: 'b.txt', content: 'target\n' },
        ]);

        // Act
        await repo.mv(['a.txt'], 'b.txt', { force: true });
        runGit(['-C', pair.peer, 'mv', '-f', 'a.txt', 'b.txt']);
        const result = snapshot(pair.ours);

        // Assert
        const peer = snapshot(pair.peer);
        expect(result.stage).toBe(peer.stage);
        expect(result.tree).toBe(peer.tree);
        await expect(readFile(path.join(pair.ours, 'b.txt'), 'utf8')).resolves.toBe('source\n');
        await expect(pathExists(pair.ours, 'a.txt')).resolves.toBe(false);
      });
    });
  });

  describe('Given an index that disagrees with the working tree', () => {
    const driftBoth = async (action: (dir: string) => Promise<void>): Promise<void> => {
      for (const dir of [pair.peer, pair.ours]) await action(dir);
    };

    const fileOverDirectory = (dir: string): Promise<void> =>
      rm(path.join(dir, 'x'), { recursive: true }).then(() =>
        writeFile(path.join(dir, 'x'), 'X\n'),
      );

    const directoryOverFile = async (dir: string): Promise<void> => {
      await rm(path.join(dir, 't'));
      await mkdir(path.join(dir, 't'));
      await writeFile(path.join(dir, 't', 'keep'), 'KEEP\n');
    };

    describe('When mv -f moves a file onto a path that is a file on disk and a directory in the index (row Z16)', () => {
      it('Then the entries beneath leave the index as in git', async () => {
        // Arrange
        await seed([
          { path: 'f', content: 'F\n' },
          { path: 'x/y', content: 'Y\n' },
        ]);
        await driftBoth(fileOverDirectory);

        // Act
        runGit(['-C', pair.peer, 'mv', '-f', 'f', 'x']);
        await repo.mv(['f'], 'x', { force: true });

        // Assert
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
      });
    });

    describe.each([
      ['Z15', 'x', fileOverDirectory, [{ path: 'x/y', content: 'Y\n' }]],
      ['Z17', 't/keep', directoryOverFile, [{ path: 't', content: 'T\n' }]],
    ] as const)(
      'When mv moves a file without force onto a drifted path (row %s)',
      (_row, destination, drift, extra) => {
        it('Then git and tsgit refuse as an existing destination and change nothing', async () => {
          // Arrange
          await seed([{ path: 'f', content: 'F\n' }, ...extra]);
          await driftBoth(drift);
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'f', destination]);
          const data = await outcomeOf(() => repo.mv(['f'], destination));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({ code: 'MV_DESTINATION_EXISTS', source: 'f', destination });
          expect(gitRun.stderr).toContain(fatalLine('destination exists', data));
          expect(lsStage(pair.ours)).toBe(stageBefore);
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        });
      },
    );

    describe.each([
      ['a forced file (row Z18)', ['-f', 'f', 't/keep'], ['f'], 't/keep', { force: true }],
      ['a plain file (row Z20)', ['f', 't/new'], ['f'], 't/new', {}],
      ['a directory (row Z19)', ['dir', 't/d'], ['dir'], 't/d', {}],
    ] as const)(
      'When mv moves %s beneath a path that is a directory on disk and a file in the index',
      (_label, gitArgs, sources, destination, opts) => {
        it('Then the leading file leaves the index as in git', async () => {
          // Arrange
          await seed([
            { path: 'f', content: 'F\n' },
            { path: 't', content: 'T\n' },
            { path: 'dir/a', content: 'A\n' },
          ]);
          await driftBoth(directoryOverFile);

          // Act
          runGit(['-C', pair.peer, 'mv', ...gitArgs]);
          await repo.mv(sources, destination, opts);

          // Assert
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        });
      },
    );
  });

  describe('Given a staged file whose working copy was edited but not re-staged', () => {
    describe('When repo.mv renames it like git mv', () => {
      it('Then the staged blob travels unchanged and the edit rides the working file', async () => {
        // Arrange
        await seed([{ path: 'a.txt', content: 'staged\n' }]);
        await writeFile(path.join(pair.peer, 'a.txt'), 'edited\n');
        await writeFile(path.join(pair.ours, 'a.txt'), 'edited\n');

        // Act
        await repo.mv(['a.txt'], 'renamed.txt');
        runGit(['-C', pair.peer, 'mv', 'a.txt', 'renamed.txt']);
        const result = snapshot(pair.ours);

        // Assert
        const peer = snapshot(pair.peer);
        expect(result.stage).toBe(peer.stage);
        expect(result.tree).toBe(peer.tree);
        await expect(readFile(path.join(pair.ours, 'renamed.txt'), 'utf8')).resolves.toBe(
          'edited\n',
        );
      });
    });
  });

  describe('Given an untracked source path absent from the working tree', () => {
    describe('When repo.mv is asked to move it', () => {
      it('Then it refuses as a bad source like git mv and mutates nothing', async () => {
        // Arrange
        await seed([{ path: 'a.txt', content: 'hello\n' }]);
        const before = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'ghost.txt', 'dest.txt']);
        const data = await outcomeOf(() => repo.mv(['ghost.txt'], 'dest.txt'));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(data).toMatchObject({ code: 'MV_BAD_SOURCE' });
        const { source, destination } = data as { source: string; destination: string };
        expect(gitRun.stderr).toContain(
          `fatal: bad source, source=${source}, destination=${destination}`,
        );
        expect(lsStage(pair.ours)).toBe(before);
      });
    });
  });

  describe('Given an untracked source path present in the working tree', () => {
    describe('When repo.mv is asked to move it', () => {
      it('Then it refuses as not under version control like git mv and mutates nothing', async () => {
        // Arrange
        await seed([{ path: 'a.txt', content: 'hello\n' }]);
        await writeBoth({ path: 'loose.txt', content: 'loose\n' });
        const before = lsStage(pair.ours);

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'loose.txt', 'dest.txt']);
        const data = await outcomeOf(() => repo.mv(['loose.txt'], 'dest.txt'));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(data).toMatchObject({ code: 'MV_SOURCE_NOT_TRACKED' });
        const { source, destination } = data as { source: string; destination: string };
        expect(gitRun.stderr).toContain(
          `fatal: not under version control, source=${source}, destination=${destination}`,
        );
        expect(lsStage(pair.ours)).toBe(before);
      });
    });
  });

  describe('Given absent, untracked, tracked-then-removed and good sources into a directory', () => {
    describe('When repo.mv skips errors', () => {
      it('Then git and tsgit skip the same sources and agree on the index', async () => {
        // Arrange
        await seed([
          { path: 'gone', content: 'g\n' },
          { path: 'f', content: 'f\n' },
          { path: 'dir/keep', content: 'k\n' },
        ]);
        await writeBoth({ path: 'untracked', content: 'u\n' });
        for (const dir of [pair.peer, pair.ours]) await rm(path.join(dir, 'gone'));
        const sources = ['ghost', 'untracked', 'gone', 'f'];

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-v', ...sources, 'dir']);
        const result = await repo.mv(sources, 'dir', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.skipped).toEqual([
          { source: 'ghost', reason: 'bad-source' },
          { source: 'untracked', reason: 'source-not-tracked' },
          { source: 'gone', reason: 'bad-source' },
        ]);
        expect(linesOf(gitRun.stdout)).toEqual(
          mvVerboseLines(sources, (source) => `dir/${source}`, result, []),
        );
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
      });
    });
  });

  describe('Given a source directory without a tracked member', () => {
    const seedDirectories = async (): Promise<void> => {
      await seed([
        { path: 'f', content: 'f\n' },
        { path: 'dir/keep', content: 'k\n' },
      ]);
      await writeBoth({ path: 'ud/u', content: 'u\n' });
      for (const dir of [pair.peer, pair.ours]) await mkdir(path.join(dir, 'emp'));
    };

    describe.each([{ source: 'ud' }, { source: 'emp' }])(
      'When repo.mv is asked to move $source',
      ({ source }) => {
        it('Then it refuses as an empty source directory like git mv and mutates nothing', async () => {
          // Arrange
          await seedDirectories();
          const before = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', source, 'z']);
          const data = await outcomeOf(() => repo.mv([source], 'z'));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({ code: 'MV_SOURCE_DIRECTORY_EMPTY', source });
          const { destination } = data as { destination: string };
          expect(gitRun.stderr).toContain(
            `fatal: source directory is empty, source=${source}, destination=${destination}`,
          );
          expect(lsStage(pair.ours)).toBe(before);
          expect(await pathExists(pair.ours, 'ud/u')).toBe(true);
          expect(await pathExists(pair.ours, 'emp')).toBe(true);
        });
      },
    );

    describe('When repo.mv skips errors', () => {
      it('Then git and tsgit skip both directories, move the file and agree on disk', async () => {
        // Arrange
        await seedDirectories();
        const sources = ['ud', 'emp', 'f'];

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-v', ...sources, 'dir']);
        const result = await repo.mv(sources, 'dir', { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.skipped).toEqual([
          { source: 'ud', reason: 'source-directory-empty' },
          { source: 'emp', reason: 'source-directory-empty' },
        ]);
        expect(linesOf(gitRun.stdout)).toEqual(
          mvVerboseLines(sources, (source) => `dir/${source}`, result, []),
        );
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        for (const dir of [pair.peer, pair.ours]) {
          expect(await pathExists(dir, 'ud/u')).toBe(true);
          expect(await pathExists(dir, 'emp')).toBe(true);
          expect(await pathExists(dir, 'dir/f')).toBe(true);
        }
      });
    });
  });

  describe('Given a destination that is already tracked', () => {
    describe('When repo.mv moves onto it without force', () => {
      it('Then it refuses like git mv and mutates nothing', async () => {
        // Arrange
        await seed([
          { path: 'a.txt', content: 'source\n' },
          { path: 'b.txt', content: 'target\n' },
        ]);
        const before = lsStage(pair.ours);

        // Act
        const peerRun = tryRunGit(['-C', pair.peer, 'mv', 'a.txt', 'b.txt']);
        let code = '';
        try {
          await repo.mv(['a.txt'], 'b.txt');
        } catch (error) {
          code = (error as TsgitError).data.code;
        }

        // Assert
        expect(peerRun.ok).toBe(false);
        expect(code).toBe('MV_DESTINATION_EXISTS');
        expect(lsStage(pair.ours)).toBe(before);
      });
    });
  });

  describe('Given a directory and a path inside it as overlapping sources', () => {
    describe('When repo.mv is asked to move both', () => {
      it('Then it refuses like git mv and mutates nothing', async () => {
        // Arrange
        await seed([
          { path: 'sub/x.txt', content: 'x\n' },
          { path: 'target/keep.txt', content: 'keep\n' },
        ]);
        const before = lsStage(pair.ours);

        // Act
        const peerRun = tryRunGit(['-C', pair.peer, 'mv', 'sub', 'sub/x.txt', 'target']);
        let code = '';
        try {
          await repo.mv(['sub', 'sub/x.txt'], 'target');
        } catch (error) {
          code = (error as TsgitError).data.code;
        }

        // Assert
        expect(peerRun.ok).toBe(false);
        expect(code).toBe('MV_OVERLAPPING_SOURCES');
        expect(lsStage(pair.ours)).toBe(before);
      });
    });
  });

  describe('Given a directory holding an empty directory and an untracked file', () => {
    describe('When repo.mv renames it and git mv renames the peer (row E)', () => {
      it('Then both twins hold the empty directory, the tracked and the untracked file', async () => {
        // Arrange
        await seed([{ path: 'd/f', content: 'f\n' }]);
        await mkdir(path.join(pair.peer, 'd/emp'));
        await mkdir(path.join(pair.ours, 'd/emp'));
        await writeBoth({ path: 'd/u', content: 'u\n' });

        // Act
        runGit(['-C', pair.peer, 'mv', 'd', 'e']);
        await repo.mv(['d'], 'e');

        // Assert
        for (const dir of [pair.peer, pair.ours]) {
          expect(await pathExists(dir, 'e/emp')).toBe(true);
          expect(await pathExists(dir, 'e/f')).toBe(true);
          expect(await pathExists(dir, 'e/u')).toBe(true);
          expect(await pathExists(dir, 'd')).toBe(false);
        }
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });
    });
  });
});

const Q200 = 'q'.repeat(200);
const L200 = 'l'.repeat(200);
const GIT_IDENTITY = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.com',
  '-c',
  'commit.gpgsign=false',
];

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'Given directories whose contents reach past PATH_MAX',
  () => {
    let root = '';
    let pathMax = 0;
    let counter = 0;
    const repos: Repository[] = [];

    beforeAll(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-mv-deep-')));
      pathMax = Number(execFileSync('getconf', ['PATH_MAX', root]).toString().trim());
    });

    afterEach(async () => {
      await Promise.all(repos.splice(0).map((repo) => repo.dispose()));
    });

    afterAll(() => {
      execFileSync('rm', ['-rf', root]);
    });

    // process.chdir is refused in vitest workers and an absolute mkdir of the chain is
    // ENAMETOOLONG, so the shell walks the chain with relative steps. `cd -P` makes dash
    // chdir to each component itself instead of composing a logical path past PATH_MAX.
    const inChain = (cwd: string, steps: ReadonlyArray<string>, command: string): void => {
      execFileSync(
        'sh',
        ['-c', 'for c in "$@"; do cd -P "$c" || exit 1; done; eval "$CMD"', 'sh', ...steps],
        {
          cwd,
          env: { ...process.env, CMD: command },
        },
      );
    };

    const buildChain = (cwd: string, steps: ReadonlyArray<string>): void => {
      execFileSync(
        'sh',
        [
          '-c',
          'for c in "$@"; do mkdir "$c" && cd -P "$c" || exit 1; done; : > leaf',
          'sh',
          ...steps,
        ],
        { cwd },
      );
    };

    const holdsLeaf = (cwd: string, steps: ReadonlyArray<string>): boolean => {
      try {
        inChain(cwd, steps, 'test -f leaf');
        return true;
      } catch {
        return false;
      }
    };

    const levelsPastPathMax = (): number => Math.floor(pathMax / (Q200.length + 1)) + 2;
    const chain = (): string[] => Array.from({ length: levelsPastPathMax() }, () => Q200);

    const newTwin = (side: string): string => {
      counter += 1;
      const repo = path.join(root, `${side}-${counter}`);
      runGit(['init', '-q', '-b', 'main', repo]);
      return repo;
    };

    const commitAll = (repo: string): void => {
      runGit(['-C', repo, 'add', '-A']);
      runGit(['-C', repo, ...GIT_IDENTITY, 'commit', '-q', '-m', 'm']);
    };

    const openTrackedRepository = async (cwd: string): Promise<Repository> => {
      const repo = await openRepository({ cwd });
      repos.push(repo);
      return repo;
    };

    const stageOf = (repo: string): string => runGit(['-C', repo, 'ls-files', '-s']);

    const seedTwin = async (side: string, tracked: ReadonlyArray<string>, deepUnder: string) => {
      const repo = newTwin(side);
      for (const file of tracked) {
        await mkdir(path.join(repo, path.dirname(file)), { recursive: true });
        await writeFile(path.join(repo, file), 'x\n');
      }
      runGit(['-C', repo, 'add', '--', ...tracked]);
      await mkdir(path.join(repo, deepUnder), { recursive: true });
      buildChain(path.join(repo, deepUnder), chain());
      return repo;
    };

    describe.each([
      { id: 'row 1', tracked: ['d/f'], deepUnder: 'd', kept: 'e/f', leafUnder: 'e' },
      { id: 'row 2', tracked: ['d/z'], deepUnder: 'd/a', kept: 'e/z', leafUnder: 'e/a' },
    ])('When git and tsgit rename a directory holding an untracked deep chain ($id)', (row) => {
      it('Then both rename it in one step and agree on the index and the disk', async () => {
        // Arrange
        const gitRepo = await seedTwin('git', row.tracked, row.deepUnder);
        const tsgitRepo = await seedTwin('tsgit', row.tracked, row.deepUnder);
        const leaf = path.join(tsgitRepo, row.deepUnder, ...chain(), 'leaf');
        expect(Buffer.byteLength(leaf)).toBeGreaterThan(pathMax);
        const sut = await openTrackedRepository(tsgitRepo);

        // Act
        runGit(['-C', gitRepo, 'mv', 'd', 'e']);
        await sut.mv(['d'], 'e');

        // Assert
        expect(stageOf(tsgitRepo)).toEqual(stageOf(gitRepo));
        for (const dir of [gitRepo, tsgitRepo]) {
          expect(await pathExists(dir, row.kept)).toBe(true);
          expect(await pathExists(dir, 'd')).toBe(false);
          expect(holdsLeaf(path.join(dir, row.leafUnder), chain())).toBe(true);
        }
      });
    });

    describe('When git and tsgit rename a directory holding a deep chain in a linked worktree (row 3)', () => {
      it('Then both rename it in one step and agree on the index and the disk', async () => {
        // Arrange
        const linked: string[] = [];
        for (const side of ['git', 'tsgit']) {
          const main = newTwin(side);
          await mkdir(path.join(main, 'd'));
          await writeFile(path.join(main, 'd/f'), 'x\n');
          commitAll(main);
          const wt = `${main}-wt`;
          runGit(['-C', main, 'worktree', 'add', '-q', '-b', `${side}-wt`, wt]);
          buildChain(path.join(wt, 'd'), chain());
          linked.push(wt);
        }
        const [gitWt, tsgitWt] = linked as [string, string];
        const sut = await openTrackedRepository(tsgitWt);

        // Act
        runGit(['-C', gitWt, 'mv', 'd', 'e']);
        await sut.mv(['d'], 'e');

        // Assert
        expect(stageOf(tsgitWt)).toEqual(stageOf(gitWt));
        for (const dir of [gitWt, tsgitWt]) {
          expect(await pathExists(dir, 'e/f')).toBe(true);
          expect(await pathExists(dir, 'd')).toBe(false);
          expect(holdsLeaf(path.join(dir, 'e'), chain())).toBe(true);
        }
      });
    });

    const seedLongDirectoryTwins = async () => {
      const destLength = pathMax - 150;
      const whole = Math.floor(destLength / (Q200.length + 1));
      const remainder = destLength - whole * (Q200.length + 1);
      const steps = [...Array.from({ length: whole }, () => Q200), 'r'.repeat(remainder - 1)];
      const dest = steps.join('/');
      const twinsOf: string[] = [];
      for (const side of ['git', 'tsgit']) {
        const repo = newTwin(side);
        for (const file of [`${L200}/f`, `${L200}/s/t`, 'b']) {
          await mkdir(path.join(repo, path.dirname(file)), { recursive: true });
          await writeFile(path.join(repo, file), 'x\n');
        }
        await writeFile(path.join(repo, `${L200}/u`), 'u\n');
        runGit(['-C', repo, 'add', '--', `${L200}/f`, `${L200}/s/t`, 'b']);
        execFileSync(
          'sh',
          ['-c', 'for c in "$@"; do mkdir "$c" && cd -P "$c" || exit 1; done', 'sh', ...steps],
          {
            cwd: repo,
          },
        );
        twinsOf.push(repo);
      }
      const [gitRepo, tsgitRepo] = twinsOf as [string, string];
      expect(Buffer.byteLength(`${dest}/${L200}`)).toBeGreaterThan(pathMax);
      expect(Buffer.byteLength(path.join(tsgitRepo, dest, 'b'))).toBeLessThan(pathMax);
      return { gitRepo, tsgitRepo, dest, steps };
    };

    describe('When git and tsgit skip errors moving a long directory and a file under a deep destination (row H)', () => {
      it('Then both move the file, refuse the directory and agree on the index and the disk', async () => {
        // Arrange
        const { gitRepo, tsgitRepo, dest, steps } = await seedLongDirectoryTwins();
        const sut = await openTrackedRepository(tsgitRepo);

        // Act
        const gitRun = tryRunGitWithExit(['-C', gitRepo, 'mv', '-k', '-v', '--', L200, 'b', dest]);
        const result = await sut.mv([L200, 'b'], dest, { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.skipped).toEqual([{ source: L200, reason: 'rename-failed' }]);
        expect(gitRun.stdout.split('\n').filter((line) => line !== '')).toEqual(
          mvVerboseLines([L200, 'b'], (source) => `${dest}/${source}`, result, [L200]),
        );
        expect(stageOf(tsgitRepo)).toEqual(stageOf(gitRepo));
        for (const dir of [gitRepo, tsgitRepo]) {
          expect(await pathExists(dir, L200)).toBe(false);
          expect(await pathExists(dir, 'b')).toBe(false);
          inChain(dir, steps, 'test -f b');
        }
      });
    });

    describe('When git and tsgit move the long directory first without skipErrors (row J)', () => {
      it('Then both refuse naming the directory destination and move nothing', async () => {
        // Arrange
        const { gitRepo, tsgitRepo, dest } = await seedLongDirectoryTwins();
        const stageBefore = stageOf(tsgitRepo);
        const sut = await openTrackedRepository(tsgitRepo);

        // Act
        const gitRun = tryRunGitWithExit(['-C', gitRepo, 'mv', '--', L200, 'b', dest]);
        const data = await sut.mv([L200, 'b'], dest).then(
          () => undefined,
          (err: unknown) => (err as TsgitError).data,
        );

        // Assert
        expect(gitRun.exitCode).toBe(128);
        // git's die() cuts its message at 4 KiB, which a Linux-length destination exceeds.
        expect(gitRun.stderr).toContain(`renaming '${L200}' to '${dest.slice(0, GIT_DIE_HEAD)}`);
        expect(data).toEqual({ code: 'PATH_TOO_LONG', path: `${dest}/${L200}` });
        expect(stageOf(tsgitRepo)).toEqual(stageBefore);
        expect(stageOf(gitRepo)).toEqual(stageBefore);
        for (const dir of [gitRepo, tsgitRepo]) {
          expect(await pathExists(dir, L200)).toBe(true);
          expect(await pathExists(dir, 'b')).toBe(true);
        }
      });
    });

    describe('When git and tsgit skip errors moving the file before the long directory (row K)', () => {
      it('Then both move the file, skip the directory, delete it and agree on the index', async () => {
        // Arrange
        const { gitRepo, tsgitRepo, dest, steps } = await seedLongDirectoryTwins();
        const sut = await openTrackedRepository(tsgitRepo);

        // Act
        const gitRun = tryRunGitWithExit(['-C', gitRepo, 'mv', '-k', '-v', '--', 'b', L200, dest]);
        const result = await sut.mv(['b', L200], dest, { skipErrors: true });

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result.skipped).toEqual([{ source: L200, reason: 'rename-failed' }]);
        expect(gitRun.stdout.split('\n').filter((line) => line !== '')).toEqual(
          mvVerboseLines(['b', L200], (source) => `${dest}/${source}`, result, [L200]),
        );
        expect(stageOf(tsgitRepo)).toEqual(stageOf(gitRepo));
        for (const dir of [gitRepo, tsgitRepo]) {
          expect(await pathExists(dir, L200)).toBe(false);
          inChain(dir, steps, 'test -f b');
        }
      });
    });
  },
);

const isCaseInsensitiveHost = async (): Promise<boolean> => {
  const probeDir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-mv-fold-probe-'));
  try {
    await writeFile(path.join(probeDir, 'Probe-File'), '');
    return existsSync(path.join(probeDir, 'probe-file'));
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
};

const CASE_INSENSITIVE = await isCaseInsensitiveHost();

const ERRNO_TEXT: Readonly<Record<string, string>> = { EINVAL: 'Invalid argument' };

const diskEntries = async (dir: string): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(dir, { recursive: true });
  return entries.filter((entry) => entry !== '.git' && !entry.startsWith(`.git${path.sep}`)).sort();
};

const outcomeOf = async (run: () => Promise<unknown>): Promise<TsgitError['data'] | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as TsgitError).data;
  }
};

const linesOf = (stdout: string): ReadonlyArray<string> =>
  stdout.split('\n').filter((line) => line !== '');

const fatalLine = (phrase: string, data: unknown): string => {
  const { source, destination } = data as { source: string; destination: string };
  return `fatal: ${phrase}, source=${source}, destination=${destination}`;
};

describe.skipIf(!GIT_AVAILABLE || !CASE_INSENSITIVE)(
  'mv porcelain interop on a case-insensitive host',
  () => {
    let pair: PeerPair;
    let repo: Repository;
    let ignorecase = 'true';

    const prepare = async (value: string): Promise<void> => {
      ignorecase = value;
      pair = await makePeerPair('mv-fold');
      runGit(['init', '-q', '-b', 'main', pair.peer]);
      repo = await openRepository({ cwd: pair.ours });
      await repo.init();
      runGit(['-C', pair.peer, 'config', 'core.ignorecase', value]);
      runGit(['-C', pair.ours, 'config', 'core.ignorecase', value]);
    };

    afterEach(async () => {
      await repo.dispose();
      await pair.dispose();
    });

    const writeBoth = async (file: string, tracked: boolean): Promise<void> => {
      for (const dir of [pair.peer, pair.ours]) {
        await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
        await writeFile(path.join(dir, file), `${file}\n`);
      }
      if (!tracked) return;
      runGit(['-C', pair.peer, 'add', '--', file]);
      await repo.add([file]);
    };

    const seed = async (tracked: ReadonlyArray<string>, untracked: ReadonlyArray<string> = []) => {
      for (const file of tracked) await writeBoth(file, true);
      for (const file of untracked) await writeBoth(file, false);
    };

    const mkdirBoth = async (rel: string): Promise<void> => {
      await mkdir(path.join(pair.peer, rel), { recursive: true });
      await mkdir(path.join(pair.ours, rel), { recursive: true });
    };

    const expectParity = async (): Promise<void> => {
      expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
      expect(await diskEntries(pair.ours)).toEqual(await diskEntries(pair.peer));
    };

    describe.each(['true', 'false'])('Given core.ignorecase=%s', (value) => {
      beforeEach(() => prepare(value));

      describe('When a directory moves onto its own case variant (row 5)', () => {
        it('Then git and tsgit both refuse with the filesystem error and leave every entry', async () => {
          // Arrange
          await seed(['d/f', 'd/g'], ['d/u']);
          const stageBefore = lsStage(pair.ours);
          const diskBefore = await diskEntries(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'd', 'D']);
          const data = await outcomeOf(() => repo.mv(['d'], 'D'));

          // Assert
          const reason = (data as { reason: string }).reason;
          expect(gitRun.exitCode).toBe(128);
          expect(gitRun.stderr).toContain(
            `renaming 'd' to 'D/d' failed: ${ERRNO_TEXT[reason] ?? reason}`,
          );
          expect(data).toMatchObject({ code: 'UNSUPPORTED_OPERATION', operation: 'filesystem' });
          expect(lsStage(pair.ours)).toBe(stageBefore);
          expect(lsStage(pair.peer)).toBe(stageBefore);
          expect(await diskEntries(pair.ours)).toEqual(diskBefore);
          expect(await diskEntries(pair.peer)).toEqual(diskBefore);
          await expectParity();
        });
      });

      describe('When a directory moves onto its case variant with skipErrors (row 5-k)', () => {
        it('Then git and tsgit both delete the source as git deletes it and record the entries under D/d', async () => {
          // Arrange
          await seed(['d/f', 'd/g', 'd/s/t'], ['d/u', 'd/s/u']);
          await mkdirBoth('d/emp');

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-v', 'd', 'D']);
          const result = await repo.mv(['d'], 'D', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(result.skipped).toEqual([{ source: 'd', reason: 'rename-failed' }]);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['d'], (source) => `D/${source}`, result, ['d']),
          );
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
          expect(lsStage(pair.ours)).toContain('D/d/f');
          for (const dir of [pair.peer, pair.ours]) expect(await diskEntries(dir)).toEqual([]);
        });
      });

      describe('When a directory holding a tracked directory moves onto a tracked sibling in another case (row 6-d)', () => {
        it('Then both refuse, or skip it under skipErrors, and change nothing', async () => {
          // Arrange
          await seed(['a/g', 'a/d/f']);
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'a/d', 'A']);
          const data = await outcomeOf(() => repo.mv(['a/d'], 'A'));
          const gitSkip = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', 'a/d', 'A']);
          const skipped = await repo.mv(['a/d'], 'A', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({
            code: 'MV_DESTINATION_EXISTS',
            source: 'a/d',
            destination: 'A/d',
          });
          expect(gitSkip.exitCode).toBe(0);
          expect(skipped.skipped).toEqual([{ source: 'a/d', reason: 'destination-exists' }]);
          expect(lsStage(pair.ours)).toBe(stageBefore);
          await expectParity();
        });
      });

      describe('When a directory moves onto a populated case variant under another parent (row L)', () => {
        const rowFiles = ['x/d/f', 'y/D/g', 'y/D/u', 'T/keep'];

        it.skipIf(process.platform === 'win32')(
          'Then without skipErrors both refuse after moving the first directory',
          async () => {
            // Arrange
            await seed(rowFiles);
            const stageBefore = lsStage(pair.ours);

            // Act
            const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'x/d', 'y/D', 'T']);
            const data = await outcomeOf(() => repo.mv(['x/d', 'y/D'], 'T'));

            // Assert
            expect(gitRun.exitCode).toBe(128);
            expect(gitRun.stderr).toContain("renaming 'y/D' to 'T/D' failed: Directory not empty");
            expect(data).toEqual({ code: 'DIRECTORY_NOT_EMPTY', path: 'y/D' });
            expect(lsStage(pair.ours)).toBe(stageBefore);
            expect(lsStage(pair.peer)).toBe(stageBefore);
            expect(await pathExists(pair.ours, 'T/d/f')).toBe(true);
            expect(await pathExists(pair.peer, 'T/d/f')).toBe(true);
            await expectParity();
          },
        );

        it.skipIf(process.platform === 'win32')(
          'Then with skipErrors both skip the second directory and agree on index and disk',
          async () => {
            // Arrange
            await seed(rowFiles);

            // Act
            const gitRun = tryRunGitWithExit([
              '-C',
              pair.peer,
              'mv',
              '-k',
              '-v',
              'x/d',
              'y/D',
              'T',
            ]);
            const result = await repo.mv(['x/d', 'y/D'], 'T', { skipErrors: true });

            // Assert
            expect(gitRun.exitCode).toBe(0);
            expect(result.skipped).toEqual([{ source: 'y/D', reason: 'rename-failed' }]);
            expect(linesOf(gitRun.stdout)).toEqual(
              mvVerboseLines(['x/d', 'y/D'], (source) => `T/${path.basename(source)}`, result, [
                'x/d',
                'y/D',
              ]),
            );
            expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
            expect(lsStage(pair.ours)).toContain('T/D/g');
            expect(lsStage(pair.ours)).toContain('T/d/f');
            expect(await pathExists(pair.ours, 'y/D')).toBe(false);
            await expectParity();
          },
        );
      });
    });

    describe('Given core.ignorecase=true', () => {
      beforeEach(() => prepare('true'));

      describe('When git mv -n moves a directory onto its case variant (row 5-n)', () => {
        it('Then tsgit reports git Renaming lines minus the directory own line', async () => {
          // Arrange
          await seed(['d/f', 'd/g'], ['d/u']);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-n', 'd', 'D']);
          const result = await repo.mv(['d'], 'D', { dryRun: true });

          // Assert
          const renameLines = linesOf(gitRun.stdout).filter((line) => line.startsWith('Renaming '));
          expect(gitRun.exitCode).toBe(0);
          expect(renameLines.slice(1)).toEqual(
            result.moved.map(({ from, to }) => `Renaming ${from} to ${to}`),
          );
        });
      });

      describe('When two directories move onto a case-variant target with skipErrors (row C)', () => {
        it('Then both twins delete both sources and agree on the index', async () => {
          // Arrange
          await seed(['d/f', 'd/s/t', 'e/e1'], ['d/u']);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-v', 'd', 'e', 'D']);
          const result = await repo.mv(['d', 'e'], 'D', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(result.skipped).toEqual([{ source: 'd', reason: 'rename-failed' }]);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['d', 'e'], (source) => `D/${source}`, result, ['d', 'e']),
          );
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
          for (const dir of [pair.peer, pair.ours]) expect(await diskEntries(dir)).toEqual([]);
        });
      });

      describe.each([
        { id: 'row 6', files: ['f', 'd/g'], argv: ['f', 'F'], force: false },
        { id: 'row 6-prime', files: ['f', 'd/g'], argv: ['f', 'F'], force: true },
        { id: 'row 6 nested', files: ['f', 'd/g'], argv: ['d/g', 'd/G'], force: false },
        { id: 'row 6-f', files: ['a/g', 'a/d/f'], argv: ['a/g', 'A'], force: false },
      ])('When a file moves onto its case variant ($id)', (row) => {
        it('Then both succeed and agree on the index and the disk', async () => {
          // Arrange
          await seed(row.files);
          const [source, target] = row.argv as [string, string];

          // Act
          const gitArgs = row.force ? ['mv', '-f', source, target] : ['mv', source, target];
          runGit(['-C', pair.peer, ...gitArgs]);
          await repo.mv([source], target, { force: row.force });

          // Assert
          await expectParity();
        });
      });
    });

    describe('Given core.ignorecase=false', () => {
      beforeEach(() => prepare('false'));

      describe.each([
        { id: 'row 6', files: ['f', 'd/g'], argv: ['f', 'F'] },
        { id: 'row 6 nested', files: ['f', 'd/g'], argv: ['d/g', 'd/G'] },
        { id: 'row 6-f', files: ['a/g', 'a/d/f'], argv: ['a/g', 'A'] },
      ])('When a file moves onto its case variant ($id)', (row) => {
        it('Then both refuse and change nothing', async () => {
          // Arrange
          await seed(row.files);
          const [source, target] = row.argv as [string, string];
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', source, target]);
          const data = await outcomeOf(() => repo.mv([source], target));

          // Assert
          expect(ignorecase).toBe('false');
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({ code: 'MV_DESTINATION_EXISTS' });
          expect(lsStage(pair.ours)).toBe(stageBefore);
          await expectParity();
        });
      });

      describe('When mv -f moves a file onto its case variant (row 6-prime)', () => {
        it('Then both move it and agree on the index and the disk', async () => {
          // Arrange
          await seed(['f', 'd/g']);

          // Act
          runGit(['-C', pair.peer, 'mv', '-f', 'f', 'F']);
          await repo.mv(['f'], 'F', { force: true });

          // Assert
          await expectParity();
        });
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'mv porcelain interop beyond a symbolic link',
  () => {
    let pair: PeerPair;
    let repo: Repository;

    beforeEach(async () => {
      pair = await makePeerPair('mv-beyond-link');
      runGit(['init', '-q', '-b', 'main', pair.peer]);
      repo = await openRepository({ cwd: pair.ours });
      await repo.init();
    });

    afterEach(async () => {
      await repo.dispose();
      await pair.dispose();
    });

    const writeBoth = async (file: string, tracked: boolean): Promise<void> => {
      for (const dir of [pair.peer, pair.ours]) {
        await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
        await writeFile(path.join(dir, file), `${file}\n`);
      }
      if (!tracked) return;
      runGit(['-C', pair.peer, 'add', '--', file]);
      await repo.add([file]);
    };

    const seed = async (tracked: ReadonlyArray<string>): Promise<void> => {
      for (const file of tracked) await writeBoth(file, true);
      for (const dir of [pair.peer, pair.ours]) {
        await mkdir(path.join(dir, '.git', 'hooks'), { recursive: true });
      }
    };

    const linkBoth = async (name: string, target: string, tracked: boolean): Promise<void> => {
      for (const dir of [pair.peer, pair.ours]) {
        await symlink(target, path.join(dir, name));
      }
      if (!tracked) return;
      runGit(['-C', pair.peer, 'add', '--', name]);
      await repo.add([name]);
    };

    // The listing follows `lnk` into each twin's own .git, whose sample hooks differ by tool;
    // what moved through the link is asserted at its .git path.
    const workTreeEntries = async (dir: string): Promise<ReadonlyArray<string>> =>
      (await diskEntries(dir)).filter((entry) => !entry.startsWith(`lnk${path.sep}`));

    const expectParity = async (): Promise<void> => {
      expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
      expect(await workTreeEntries(pair.ours)).toEqual(await workTreeEntries(pair.peer));
    };

    const expectBeyondLink = async (
      args: ReadonlyArray<string>,
      run: () => Promise<unknown>,
      expected: { readonly source: string; readonly destination: string },
    ): Promise<void> => {
      const stageBefore = lsStage(pair.ours);
      const diskBefore = await workTreeEntries(pair.ours);

      const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', ...args]);
      const data = await outcomeOf(run);

      expect(gitRun.exitCode).toBe(128);
      expect(data).toMatchObject({ code: 'MV_DESTINATION_BEYOND_SYMLINK', ...expected });
      expect(gitRun.stderr).toContain(fatalLine('destination is beyond a symbolic link', data));
      expect(lsStage(pair.ours)).toBe(stageBefore);
      expect(await workTreeEntries(pair.ours)).toEqual(diskBefore);
      await expectParity();
    };

    const seedLinkedRepo = async (): Promise<void> => {
      await seed(['dir/a', 'dir/b', 'f', 'sub/keep']);
      await linkBoth('lnk', '.git', true);
      await linkBoth('inner', 'sub', true);
      await linkBoth('dang', 'nowhere', true);
      await linkBoth('pointer', 'f', true);
    };

    describe('Given an untracked dangling link', () => {
      beforeEach(async () => {
        await seed(['f']);
        await linkBoth('dl2', 'nowhere', false);
      });

      describe('When it is moved (row U6)', () => {
        it('Then git and tsgit refuse it as not under version control', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'dl2', 'z']);
          const data = await outcomeOf(() => sut.mv(['dl2'], 'z'));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({ code: 'MV_SOURCE_NOT_TRACKED', source: 'dl2' });
          expect(gitRun.stderr).toContain(fatalLine('not under version control', data));
          expect(lsStage(pair.ours)).toBe(stageBefore);
          await expectParity();
        });
      });
    });

    describe('Given a tracked link to the git directory', () => {
      beforeEach(seedLinkedRepo);

      describe('When a directory moves beyond the link (row Y1)', () => {
        it('Then git and tsgit refuse naming the first member and write nothing', async () => {
          // Arrange
          const sut = repo;

          // Act & Assert
          await expectBeyondLink(['dir', 'lnk/hooks/x'], () => sut.mv(['dir'], 'lnk/hooks/x'), {
            source: 'dir/a',
            destination: 'lnk/hooks/x/a',
          });
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, '.git/hooks/x/a')).toBe(false);
          }
        });
      });

      describe.each([false, true])(
        'When a file moves beyond the link, force=%s (row Y2)',
        (force) => {
          it('Then git and tsgit refuse naming the file and write nothing', async () => {
            // Arrange
            const sut = repo;
            const args = force
              ? ['-f', 'f', 'lnk/hooks/pre-commit']
              : ['f', 'lnk/hooks/pre-commit'];

            // Act & Assert
            await expectBeyondLink(args, () => sut.mv(['f'], 'lnk/hooks/pre-commit', { force }), {
              source: 'f',
              destination: 'lnk/hooks/pre-commit',
            });
            for (const dir of [pair.peer, pair.ours]) {
              expect(await pathExists(dir, '.git/hooks/pre-commit')).toBe(false);
            }
          });
        },
      );

      describe('When skipErrors moves a directory beyond the link (row Y3)', () => {
        it('Then both rename it through the link, keep the index and tsgit skips each member', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit([
            '-C',
            pair.peer,
            'mv',
            '-k',
            '-v',
            'dir',
            'lnk/hooks/y',
          ]);
          const result = await sut.mv(['dir'], 'lnk/hooks/y', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(result.moved).toEqual([]);
          expect(result.skipped).toEqual([
            { source: 'dir/a', reason: 'destination-beyond-symlink' },
            { source: 'dir/b', reason: 'destination-beyond-symlink' },
          ]);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['dir'], () => 'lnk/hooks/y', result, ['dir']),
          );
          expect(lsStage(pair.ours)).toBe(stageBefore);
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, 'dir')).toBe(false);
            expect(await pathExists(dir, '.git/hooks/y/a')).toBe(true);
          }
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        });
      });

      describe('When skipErrors moves a file beyond the link (row Y4)', () => {
        it('Then git prints nothing, tsgit skips it and nothing changes', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);
          const diskBefore = await workTreeEntries(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit([
            '-C',
            pair.peer,
            'mv',
            '-k',
            '-v',
            'f',
            'lnk/hooks/pre-commit',
          ]);
          const result = await sut.mv(['f'], 'lnk/hooks/pre-commit', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(gitRun.stdout).toBe('');
          expect(result).toEqual({
            moved: [],
            skipped: [{ source: 'f', reason: 'destination-beyond-symlink' }],
          });
          expect(mvVerboseLines(['f'], () => 'lnk/hooks/pre-commit', result, [])).toEqual([]);
          expect(lsStage(pair.ours)).toBe(stageBefore);
          expect(await workTreeEntries(pair.ours)).toEqual(diskBefore);
          await expectParity();
        });
      });

      describe('When skipErrors moves a directory and an absent source into the link (row Y5)', () => {
        it('Then git prints one line and both rename the directory through the link', async () => {
          // Arrange
          const sut = repo;

          // Act
          const gitRun = tryRunGitWithExit([
            '-C',
            pair.peer,
            'mv',
            '-k',
            '-v',
            'dir',
            'f2',
            'lnk/hooks',
          ]);
          const result = await sut.mv(['dir', 'f2'], 'lnk/hooks', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(linesOf(gitRun.stdout)).toHaveLength(1);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['dir', 'f2'], (source) => `lnk/hooks/${source}`, result, ['dir']),
          );
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, '.git/hooks/dir/a')).toBe(true);
          }
          await expectParity();
        });
      });

      describe('When a file moves to a destination naming the link plus a slash (row Y10)', () => {
        it('Then git and tsgit refuse naming the destination inside the link', async () => {
          // Arrange
          const sut = repo;

          // Act & Assert
          await expectBeyondLink(['f', 'inner/'], () => sut.mv(['f'], 'inner/'), {
            source: 'f',
            destination: 'inner/f',
          });
        });
      });
    });

    describe('Given a tracked link to a directory inside the work tree', () => {
      beforeEach(seedLinkedRepo);

      describe.each([
        ['a file (row Y6)', ['f'], 'inner/g', 'f', 'inner/g'],
        ['a directory (row Y6)', ['dir'], 'inner/x', 'dir/a', 'inner/x/a'],
        ['a file below a dangling link (row Y8)', ['f'], 'dang/x', 'f', 'dang/x'],
        ['a file below a link to a file (row Y8)', ['f'], 'pointer/x', 'f', 'pointer/x'],
      ] as const)(
        'When %s moves beyond the link',
        (_label, sources, destination, source, expected) => {
          it('Then git and tsgit refuse naming the pair and write nothing', async () => {
            // Arrange
            const sut = repo;

            // Act & Assert
            await expectBeyondLink([...sources, destination], () => sut.mv(sources, destination), {
              source,
              destination: expected,
            });
          });
        },
      );

      describe('When skipErrors moves a directory beyond the link (row Y7)', () => {
        it('Then both leave the members untracked under the link target and keep the index', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-v', 'dir', 'inner/x']);
          const result = await sut.mv(['dir'], 'inner/x', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['dir'], () => 'inner/x', result, ['dir']),
          );
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, 'sub/x/a')).toBe(true);
          }
          expect(lsStage(pair.ours)).toBe(stageBefore);
          await expectParity();
        });
      });

      describe('When a directory moves beyond a link into the directory with a slash (rows Y10, Y11)', () => {
        it('Then git and tsgit refuse without skipErrors', async () => {
          // Arrange
          const sut = repo;

          // Act & Assert
          await expectBeyondLink(['dir', 'inner/'], () => sut.mv(['dir'], 'inner/'), {
            source: 'dir/a',
            destination: 'inner/dir/a',
          });
        });

        it('Then both move the directory and keep the file with skipErrors', async () => {
          // Arrange
          const sut = repo;

          // Act
          const gitRun = tryRunGitWithExit([
            '-C',
            pair.peer,
            'mv',
            '-k',
            '-v',
            'dir',
            'f',
            'inner/',
          ]);
          const result = await sut.mv(['dir', 'f'], 'inner/', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(linesOf(gitRun.stdout)).toHaveLength(1);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['dir', 'f'], (source) => `inner/${source}`, result, ['dir']),
          );
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, 'sub/dir/a')).toBe(true);
            expect(await pathExists(dir, 'f')).toBe(true);
          }
          await expectParity();
        });
      });

      describe('When skipErrors moves a file and a directory into the link with a slash (row Y11)', () => {
        it('Then both move the directory and keep the file, the file coming first', async () => {
          // Arrange
          const sut = repo;

          // Act
          const gitRun = tryRunGitWithExit([
            '-C',
            pair.peer,
            'mv',
            '-k',
            '-v',
            'f',
            'dir',
            'inner/',
          ]);
          const result = await sut.mv(['f', 'dir'], 'inner/', { skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(linesOf(gitRun.stdout)).toEqual(
            mvVerboseLines(['f', 'dir'], (source) => `inner/${source}`, result, ['dir']),
          );
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, 'sub/dir/a')).toBe(true);
            expect(await pathExists(dir, 'f')).toBe(true);
          }
          await expectParity();
        });
      });

      describe.each([
        ['a file', 'f', 'inner', 'destination exists'],
        ['a directory', 'dir', 'inner', 'destination already exists'],
        ['a file onto the git-dir link', 'f', 'lnk', 'destination exists'],
      ])('When %s moves onto the link itself (row Y16)', (_label, source, link, phrase) => {
        it('Then git and tsgit refuse as an existing destination', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', source, link]);
          const data = await outcomeOf(() => sut.mv([source], link));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({
            code: 'MV_DESTINATION_EXISTS',
            source,
            destination: link,
          });
          expect(gitRun.stderr).toContain(fatalLine(phrase, data));
          expect(lsStage(pair.ours)).toBe(stageBefore);
          await expectParity();
        });
      });

      describe('When two files bound for the same name move into the link (row Y20)', () => {
        it('Then git and tsgit refuse the first as beyond the link before the collision', async () => {
          // Arrange
          const sut = repo;
          await writeBoth('dup/f', true);

          // Act & Assert
          await expectBeyondLink(['f', 'dup/f', 'inner/'], () => sut.mv(['f', 'dup/f'], 'inner/'), {
            source: 'f',
            destination: 'inner/f',
          });
        });
      });

      describe.each(['dang/', 'pointer/'])(
        'When a file moves to %s, a link that is no directory (row Y12)',
        (destination) => {
          it('Then git and tsgit refuse as the directory missing naming the destination', async () => {
            // Arrange
            const sut = repo;

            // Act
            const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'f', destination]);
            const data = await outcomeOf(() => sut.mv(['f'], destination));

            // Assert
            expect(gitRun.exitCode).toBe(128);
            expect(data).toMatchObject({
              code: 'MV_DESTINATION_DIRECTORY_MISSING',
              destination,
            });
            expect(gitRun.stderr).toContain(
              fatalLine('destination directory does not exist', data),
            );
            await expectParity();
          });
        },
      );

      describe('When the link is the source and the destination is absent with a slash (row F5)', () => {
        it('Then git and tsgit rename the link to it', async () => {
          // Arrange
          const sut = repo;

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'inner', 'fresh/']);
          const result = await sut.mv(['inner'], 'fresh/');

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(result.moved).toEqual([{ from: 'inner', to: 'fresh' }]);
          await expectParity();
        });
      });

      describe('When a dry run moves a directory beyond the link (row Y13)', () => {
        it('Then git and tsgit refuse, and with skipErrors both return and change nothing', async () => {
          // Arrange
          const sut = repo;
          await expectBeyondLink(
            ['-n', 'dir', 'inner/x'],
            () => sut.mv(['dir'], 'inner/x', { dryRun: true }),
            { source: 'dir/a', destination: 'inner/x/a' },
          );

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-n', '-k', 'dir', 'inner/x']);
          const result = await sut.mv(['dir'], 'inner/x', { dryRun: true, skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(result.moved).toEqual([]);
          for (const dir of [pair.peer, pair.ours]) {
            expect(await pathExists(dir, 'dir/a')).toBe(true);
            expect(await pathExists(dir, 'sub/x')).toBe(false);
          }
          await expectParity();
        });
      });
    });

    describe('an existing destination reached through a link', () => {
      const seedTarget = async (trackedTarget: boolean, trackedLink: boolean): Promise<void> => {
        await seed(['dir/a', 'f']);
        await writeBoth('sub/keep', trackedTarget);
        await writeBoth('sub/f', false);
        await linkBoth('inner', 'sub', trackedLink);
      };

      const keptContent = async (): Promise<ReadonlyArray<string>> => [
        await readFile(path.join(pair.peer, 'sub', 'keep'), 'utf8'),
        await readFile(path.join(pair.ours, 'sub', 'keep'), 'utf8'),
      ];

      describe.each([
        [true, true],
        [false, true],
        [true, false],
      ])('Given tracked target %s, tracked link %s', (trackedTarget, trackedLink) => {
        beforeEach(() => seedTarget(trackedTarget, trackedLink));

        describe('When a file moves onto it without force (rows Y17, Z1)', () => {
          it('Then git and tsgit refuse as an existing destination and write nothing', async () => {
            // Arrange
            const sut = repo;
            const stageBefore = lsStage(pair.ours);

            // Act
            const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'f', 'inner/keep']);
            const data = await outcomeOf(() => sut.mv(['f'], 'inner/keep'));

            // Assert
            expect(gitRun.exitCode).toBe(128);
            expect(data).toMatchObject({
              code: 'MV_DESTINATION_EXISTS',
              source: 'f',
              destination: 'inner/keep',
            });
            expect(gitRun.stderr).toContain(fatalLine('destination exists', data));
            expect(lsStage(pair.ours)).toBe(stageBefore);
            await expectParity();
          });
        });

        describe('When a file moves onto it with force (rows Y18, Z2, Z3, Z4)', () => {
          it('Then both overwrite the file behind the link and agree on the index', async () => {
            // Arrange
            const sut = repo;

            // Act
            runGit(['-C', pair.peer, 'mv', '-f', 'f', 'inner/keep']);
            const result = await sut.mv(['f'], 'inner/keep', { force: true });

            // Assert
            expect(result.moved).toEqual([{ from: 'f', to: 'inner/keep' }]);
            expect(await keptContent()).toEqual(['f\n', 'f\n']);
            await expectParity();
          });
        });
      });

      describe('Given the existing destination and a source directory', () => {
        beforeEach(() => seedTarget(true, true));

        describe.each([false, true])(
          'When a directory moves onto it, force=%s (row Z10)',
          (force) => {
            it('Then git and tsgit refuse as an existing destination', async () => {
              // Arrange
              const sut = repo;
              const args = force ? ['-f', 'dir', 'inner/keep'] : ['dir', 'inner/keep'];

              // Act
              const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', ...args]);
              const data = await outcomeOf(() => sut.mv(['dir'], 'inner/keep', { force }));

              // Assert
              expect(gitRun.exitCode).toBe(128);
              expect(data).toMatchObject({ code: 'MV_DESTINATION_EXISTS' });
              expect(gitRun.stderr).toContain(fatalLine('destination already exists', data));
              await expectParity();
            });
          },
        );

        describe('When skipErrors moves a file onto it (row Z5)', () => {
          it('Then git prints nothing, tsgit skips it and nothing changes', async () => {
            // Arrange
            const sut = repo;

            // Act
            const gitRun = tryRunGitWithExit([
              '-C',
              pair.peer,
              'mv',
              '-k',
              '-v',
              'f',
              'inner/keep',
            ]);
            const result = await sut.mv(['f'], 'inner/keep', { skipErrors: true });

            // Assert
            expect(gitRun.exitCode).toBe(0);
            expect(gitRun.stdout).toBe('');
            expect(result).toEqual({
              moved: [],
              skipped: [{ source: 'f', reason: 'destination-exists' }],
            });
            await expectParity();
          });
        });

        describe('When a dry run with force moves a file onto it (row Z7)', () => {
          it('Then both report the move and change nothing', async () => {
            // Arrange
            const sut = repo;
            const stageBefore = lsStage(pair.ours);

            // Act
            const gitRun = tryRunGitWithExit([
              '-C',
              pair.peer,
              'mv',
              '-n',
              '-f',
              'f',
              'inner/keep',
            ]);
            const result = await sut.mv(['f'], 'inner/keep', { dryRun: true, force: true });

            // Assert
            expect(gitRun.exitCode).toBe(0);
            expect(result.moved).toEqual([{ from: 'f', to: 'inner/keep' }]);
            expect(lsStage(pair.ours)).toBe(stageBefore);
            expect(await keptContent()).toEqual(['sub/keep\n', 'sub/keep\n']);
            await expectParity();
          });
        });

        describe('When skipErrors with force moves a file onto it (row Z6)', () => {
          it('Then both overwrite the file behind the link and agree on the index', async () => {
            // Arrange
            const sut = repo;

            // Act
            runGit(['-C', pair.peer, 'mv', '-k', '-f', 'f', 'inner/keep']);
            const result = await sut.mv(['f'], 'inner/keep', { skipErrors: true, force: true });

            // Assert
            expect(result).toEqual({ moved: [{ from: 'f', to: 'inner/keep' }], skipped: [] });
            expect(await keptContent()).toEqual(['f\n', 'f\n']);
            await expectParity();
          });
        });

        describe('When a dry run without force moves a file onto it (row Z8)', () => {
          it('Then git and tsgit refuse as an existing destination and change nothing', async () => {
            // Arrange
            const sut = repo;
            const stageBefore = lsStage(pair.ours);

            // Act
            const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-n', 'f', 'inner/keep']);
            const data = await outcomeOf(() => sut.mv(['f'], 'inner/keep', { dryRun: true }));

            // Assert
            expect(gitRun.exitCode).toBe(128);
            expect(data).toMatchObject({
              code: 'MV_DESTINATION_EXISTS',
              source: 'f',
              destination: 'inner/keep',
            });
            expect(gitRun.stderr).toContain(fatalLine('destination exists', data));
            expect(lsStage(pair.ours)).toBe(stageBefore);
            await expectParity();
          });
        });

        describe('When a file moves into the linked directory holding the same name (row Z11)', () => {
          it('Then git and tsgit refuse as an existing destination', async () => {
            // Arrange
            const sut = repo;

            // Act
            const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'f', 'inner/']);
            const data = await outcomeOf(() => sut.mv(['f'], 'inner/'));

            // Assert
            expect(gitRun.exitCode).toBe(128);
            expect(data).toMatchObject({ code: 'MV_DESTINATION_EXISTS', destination: 'inner/f' });
            expect(gitRun.stderr).toContain(fatalLine('destination exists', data));
            await expectParity();
          });
        });
      });

      describe('Given the linked directory holding an untracked file of the same name', () => {
        beforeEach(() => seedTarget(true, true));

        describe.each([
          ['Z12', ['-f', 'f', 'inner/'], { force: true }, 'inner/'],
          ['Z12', ['-f', 'f', 'inner/f'], { force: true }, 'inner/f'],
          ['Z13', ['-k', '-f', 'f', 'inner/'], { force: true, skipErrors: true }, 'inner/'],
        ] as const)(
          'When a file is forced into it (row %s, %j)',
          (_row, gitArgs, opts, destination) => {
            it('Then both overwrite the file behind the link and drop the link from the index', async () => {
              // Arrange
              const sut = repo;

              // Act
              runGit(['-C', pair.peer, 'mv', ...gitArgs]);
              const result = await sut.mv(['f'], destination, opts);

              // Assert
              expect(result).toEqual({ moved: [{ from: 'f', to: 'inner/f' }], skipped: [] });
              expect(lsStage(pair.ours)).not.toContain('\tinner\n');
              for (const dir of [pair.peer, pair.ours]) {
                await expect(readFile(path.join(dir, 'sub', 'f'), 'utf8')).resolves.toBe('f\n');
              }
              await expectParity();
            });
          },
        );

        describe('When a file is forced onto the link itself (row Z14)', () => {
          it('Then both replace the link with a regular file holding the blob', async () => {
            // Arrange
            const sut = repo;

            // Act
            runGit(['-C', pair.peer, 'mv', '-f', 'f', 'inner']);
            await sut.mv(['f'], 'inner', { force: true });

            // Assert
            for (const dir of [pair.peer, pair.ours]) {
              expect((await lstat(path.join(dir, 'inner'))).isFile()).toBe(true);
              await expect(readFile(path.join(dir, 'inner'), 'utf8')).resolves.toBe('f\n');
            }
            expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
          });
        });
      });

      describe('Given a link two levels down', () => {
        describe('When a file is forced through the deeper link (row Z9)', () => {
          it('Then that link leaves the index and the shallower one stays', async () => {
            // Arrange
            const sut = repo;
            await seedTarget(true, true);
            for (const dir of [pair.peer, pair.ours]) {
              await mkdir(path.join(dir, 'deep', 'real'), { recursive: true });
            }
            await linkBoth('deep/real/dl', '../../sub', true);

            // Act
            runGit(['-C', pair.peer, 'mv', '-f', 'f', 'deep/real/dl/keep']);
            await sut.mv(['f'], 'deep/real/dl/keep', { force: true });

            // Assert
            expect(lsStage(pair.ours)).not.toContain('deep/real/dl\n');
            expect(lsStage(pair.ours)).toContain('inner');
            await expectParity();
          });
        });
      });
    });

    describe('Given a tracked link to the git directory and an existing file behind it', () => {
      beforeEach(async () => {
        await seed(['f']);
        await linkBoth('lnk', '.git', true);
        for (const dir of [pair.peer, pair.ours]) {
          await writeFile(path.join(dir, '.git', 'description'), 'original\n');
        }
      });

      describe('When a file moves onto it without force (row Z21)', () => {
        it('Then git and tsgit refuse as an existing destination and leave the file', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'f', 'lnk/description']);
          const data = await outcomeOf(() => sut.mv(['f'], 'lnk/description'));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({
            code: 'MV_DESTINATION_EXISTS',
            source: 'f',
            destination: 'lnk/description',
          });
          expect(gitRun.stderr).toContain(fatalLine('destination exists', data));
          expect(lsStage(pair.ours)).toBe(stageBefore);
          for (const dir of [pair.peer, pair.ours]) {
            await expect(readFile(path.join(dir, '.git', 'description'), 'utf8')).resolves.toBe(
              'original\n',
            );
          }
        });
      });

      describe('When skipErrors and force move a file onto it (row Z21)', () => {
        it('Then both overwrite the file inside the git directory', async () => {
          // Arrange
          const sut = repo;

          // Act
          runGit(['-C', pair.peer, 'mv', '-k', '-f', 'f', 'lnk/description']);
          await sut.mv(['f'], 'lnk/description', { skipErrors: true, force: true });

          // Assert
          for (const dir of [pair.peer, pair.ours]) {
            await expect(readFile(path.join(dir, '.git', 'description'), 'utf8')).resolves.toBe(
              'f\n',
            );
          }
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        });
      });

      describe('When a file is forced onto it (row Z21)', () => {
        it('Then both overwrite the file inside the git directory', async () => {
          // Arrange
          const sut = repo;

          // Act
          runGit(['-C', pair.peer, 'mv', '-f', 'f', 'lnk/description']);
          await sut.mv(['f'], 'lnk/description', { force: true });

          // Assert
          for (const dir of [pair.peer, pair.ours]) {
            await expect(readFile(path.join(dir, '.git', 'description'), 'utf8')).resolves.toBe(
              'f\n',
            );
          }
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        });
      });
    });

    describe('Given a tracked link inside the directory being moved', () => {
      describe('When the directory moves into itself through the link (row Y15)', () => {
        it('Then git and tsgit refuse as into-self', async () => {
          // Arrange
          const sut = repo;
          await seed(['dir/a', 'sub/keep']);
          await linkBoth('dir/l', '../sub', true);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', 'dir', 'dir/l/x']);
          const data = await outcomeOf(() => sut.mv(['dir'], 'dir/l/x'));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(data).toMatchObject({
            code: 'MV_INTO_SELF',
            source: 'dir',
            destination: 'dir/l/x',
          });
          expect(gitRun.stderr).toContain(fatalLine('can not move directory into itself', data));
          await expectParity();
        });
      });
    });

    describe('Given a link that the directory of a later file is reached through', () => {
      beforeEach(async () => {
        await seed(['m/k', 'm/f', 'f']);
        await linkBoth('k', 'm', true);
        await linkBoth('l', 'k', true);
      });

      const expectLinkAloneRenamed = async (): Promise<void> => {
        await expectParity();
        for (const dir of [pair.peer, pair.ours]) {
          expect(await readlink(path.join(dir, 'm/k'))).toBe('m');
          expect(await readFile(path.join(dir, 'f'), 'utf8')).toBe('f\n');
          expect(await readFile(path.join(dir, 'm/f'), 'utf8')).toBe('m/f\n');
        }
      };

      describe('When force moves the link, then the file', () => {
        it('Then both refuse the rename of the file and leave the same tree and index', async () => {
          // Arrange
          const sut = repo;
          const stageBefore = lsStage(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-f', 'k', 'f', 'l/']);
          const data = await outcomeOf(() => sut.mv(['k', 'f'], 'l/', { force: true }));

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(gitRun.stderr).toContain(
            "fatal: renaming 'f' to 'l/f' failed: No such file or directory",
          );
          expect(data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
          expect(lsStage(pair.ours)).toBe(stageBefore);
          await expectLinkAloneRenamed();
        });
      });

      describe('When force and skipErrors move the link, then the file', () => {
        it('Then both skip the file and leave the same tree and index', async () => {
          // Arrange
          const sut = repo;

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-f', 'k', 'f', 'l/']);
          const result = await sut.mv(['k', 'f'], 'l/', { force: true, skipErrors: true });

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(result).toEqual({
            moved: [{ from: 'k', to: 'l/k' }],
            skipped: [{ source: 'f', reason: 'rename-failed' }],
          });
          await expectLinkAloneRenamed();
        });
      });
    });

    describe('Given a skipped file whose index entry another move replaces', () => {
      describe('When skipErrors and force move b and D/b/k into D/ with D/b a link to a read-only directory', () => {
        it('Then both exit 0 with the index {D/b} and keep what the link leads to', async () => {
          // Arrange
          const sut = repo;
          await seed(['D/b/k', 'b']);
          for (const dir of [pair.peer, pair.ours]) {
            await rename(path.join(dir, 'D', 'b'), path.join(dir, 'realdir'));
            await symlink('../realdir', path.join(dir, 'D', 'b'));
            await chmod(path.join(dir, 'realdir'), 0o555);
          }

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'mv', '-k', '-f', 'b', 'D/b/k', 'D/']);
          const outcome = await sut
            .mv(['b', 'D/b/k'], 'D/', { skipErrors: true, force: true })
            .then(() => 'resolved')
            .catch((err: unknown) => err);
          for (const dir of [pair.peer, pair.ours]) await chmod(path.join(dir, 'realdir'), 0o755);

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(outcome).toBe('resolved');
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
          for (const dir of [pair.peer, pair.ours]) {
            await expect(readFile(path.join(dir, 'realdir', 'k'), 'utf8')).resolves.toBe('D/b/k\n');
          }
        });
      });
    });
  },
);
