import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { type MvOptions, mv } from '../../../../src/application/commands/mv.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { updateConfigEntries } from '../../../../src/application/primitives/update-config.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import {
  fileNotFound,
  notADirectory,
  pathTooLong,
  permissionDenied,
  unsupportedOperation,
} from '../../../../src/domain/error.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import { TsgitError } from '../../../../src/domain/index.js';
import type { FileMode, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import {
  seedIndex,
  UNREADABLE_INDEXES,
  withIndexFaultUnderLock,
  withIndexGoneAtRead,
} from './add-index-fixtures.js';
import { asBareContext, seedRepo, snapshotFiles } from './fixtures.js';
import {
  populateSubmodule,
  type SubmoduleFixture,
  unmergeEntry,
  withSubmodule,
} from './submodule-fixtures.js';

const MS_PER_SECOND = 1000;
const STAGED_AT_MS = 1_700_000_000_000;

const seedAndStage = async (workingTree: Readonly<Record<string, string>>): Promise<Context> => {
  const ctx = createMemoryContext();
  await seedRepo(ctx, { workingTree });
  await add(ctx, Object.keys(workingTree));
  return ctx;
};

const work = (ctx: Context, path: string): string => `${ctx.layout.workDir}/${path}`;
const indexFile = (ctx: Context): string => `${ctx.layout.gitDir}/index`;
const exists = (ctx: Context, path: string): Promise<boolean> => ctx.fs.exists(work(ctx, path));
const readWork = (ctx: Context, path: string): Promise<string> => ctx.fs.readUtf8(work(ctx, path));

const indexEntry = async (ctx: Context, path: string) => {
  const index = await readIndex(ctx);
  return index.entries.find((entry) => entry.path === path);
};

/** Flags the staged entry skip-worktree, as `update-index --skip-worktree` does, and returns it. */
const markSkipWorktree = async (ctx: Context, path: string): Promise<IndexEntry> => {
  const { entries } = await readIndex(ctx);
  const flagged = entries.map((entry) =>
    entry.path === path ? { ...entry, flags: { ...entry.flags, skipWorktree: true } } : entry,
  );
  const lock = await acquireIndexLock(ctx);
  await lock.commit(flagged, 'update');
  return flagged.find((entry) => entry.path === path) as IndexEntry;
};

const expectError = async (fn: () => Promise<unknown>, code: string): Promise<TsgitError> => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe(code);
  return caught as TsgitError;
};

/** A repository whose index records a gitlink at each path, each an empty directory. */
const withGitlinks = async (paths: ReadonlyArray<string>): Promise<Context> => {
  const ctx = createMemoryContext();
  await seedRepo(ctx, {});
  await seedIndex(
    ctx,
    paths.map((path) => ({ path, text: 'recorded\n', mode: FILE_MODE.GITLINK })),
  );
  for (const path of paths) await ctx.fs.mkdir(work(ctx, path));
  return ctx;
};

const MV_CALLS: ReadonlyArray<{
  readonly call: string;
  readonly sources: ReadonlyArray<string>;
  readonly options: MvOptions;
}> = [
  { call: 'a file', sources: ['a.txt'], options: {} },
  { call: 'a file with skipErrors', sources: ['a.txt'], options: { skipErrors: true } },
  { call: 'a file with dryRun', sources: ['a.txt'], options: { dryRun: true } },
  { call: 'a source outside the repository', sources: ['../x'], options: {} },
  { call: 'two overlapping sources', sources: ['d', 'd/x.txt'], options: {} },
];

describe('mv', () => {
  describe('Given an empty source list', () => {
    describe('When mv', () => {
      it('Then throws EMPTY_PATHSPEC', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        // Act / Assert
        await expectError(() => mv(ctx, [], 'b.txt'), 'EMPTY_PATHSPEC');
      });
    });
  });

  describe('Given MERGE_HEAD over a clean index', () => {
    describe('When mv runs', () => {
      it('Then it moves the file', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a\n' });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'a'.repeat(40)}\n`);

        // Act
        await mv(ctx, ['a.txt'], 'b.txt');

        // Assert
        expect([await exists(ctx, 'a.txt'), await readWork(ctx, 'b.txt')]).toEqual([false, 'a\n']);
      });
    });
  });

  describe('Given a tracked file', () => {
    describe('When mv renames it', () => {
      it('Then moved lists from→to, working file moved, index repathed with same blob', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const before = await indexEntry(ctx, 'a.txt');

        // Act
        const result = await mv(ctx, ['a.txt'], 'b.txt');

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'b.txt' }]);
        expect(result.skipped).toEqual([]);
        expect(await exists(ctx, 'a.txt')).toBe(false);
        expect(await readWork(ctx, 'b.txt')).toBe('a');
        const after = await indexEntry(ctx, 'b.txt');
        expect(after?.id).toBe(before?.id);
        expect(await indexEntry(ctx, 'a.txt')).toBeUndefined();
      });
    });
  });

  describe('Given a tracked file with an unstaged working-tree edit', () => {
    describe('When mv renames it', () => {
      it('Then the working content travels and the index keeps the staged blob (cache-entry copy)', async () => {
        // Arrange — stage 'a.txt'='committed', then edit on disk WITHOUT re-staging.
        const ctx = await seedAndStage({ 'a.txt': 'committed' });
        const staged = await indexEntry(ctx, 'a.txt');
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'modified-on-disk');

        // Act
        await mv(ctx, ['a.txt'], 'b.txt');

        // Assert — working file = edited bytes; index blob = the staged blob (no re-hash).
        expect(await readWork(ctx, 'b.txt')).toBe('modified-on-disk');
        const moved = await indexEntry(ctx, 'b.txt');
        expect(moved?.id).toBe(staged?.id);
      });
    });
  });

  describe('Given a tracked file rewritten at the same size in the second it was staged', () => {
    describe('When mv renames it a second later', () => {
      it('Then the moved entry is written with size 0, so no later stat can read it clean', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(STAGED_AT_MS);
          const ctx = await seedAndStage({ 'a.txt': 'abc\n' });
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'xyz\n');
          vi.setSystemTime(STAGED_AT_MS + MS_PER_SECOND);
          const sut = mv;

          // Act
          await sut(ctx, ['a.txt'], 'b.txt');

          // Assert
          expect((await indexEntry(ctx, 'b.txt'))?.fileSize).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a tracked file rewritten at the same size in the second it was staged, and an untracked source', () => {
    describe('When mv skips the untracked source a second later', () => {
      it('Then the index is left as it was, as no entry moved', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(STAGED_AT_MS);
          const ctx = await seedAndStage({ 'a.txt': 'abc\n' });
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'xyz\n');
          await ctx.fs.writeUtf8(work(ctx, 'untracked.txt'), 'new\n');
          const written = await ctx.fs.read(indexFile(ctx));
          vi.setSystemTime(STAGED_AT_MS + MS_PER_SECOND);
          const sut = mv;

          // Act
          const result = await sut(ctx, ['untracked.txt'], 'b.txt', { skipErrors: true });

          // Assert
          expect(result.skipped).toEqual([
            { source: 'untracked.txt', reason: 'source-not-tracked' },
          ]);
          expect(await ctx.fs.read(indexFile(ctx))).toEqual(written);
          expect(await ctx.fs.exists(`${indexFile(ctx)}.lock`)).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a repository without an index and an untracked source', () => {
    describe('When mv skips the source', () => {
      it('Then no index is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'untracked.txt': 'new\n' } });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['untracked.txt'], 'b.txt', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'untracked.txt', reason: 'source-not-tracked' }]);
        expect(await ctx.fs.exists(indexFile(ctx))).toBe(false);
      });
    });
  });

  describe('Given a skip-worktree file rewritten at the same size in the second it was staged', () => {
    describe('When mv renames it a second later', () => {
      it('Then the moved entry keeps its recorded size, as a refresh leaves a skip-worktree entry alone', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(STAGED_AT_MS);
          const ctx = await seedAndStage({ 'a.txt': 'abc\n' });
          const staged = await markSkipWorktree(ctx, 'a.txt');
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'xyz\n');
          vi.setSystemTime(STAGED_AT_MS + MS_PER_SECOND);
          const sut = mv;

          // Act
          await sut(ctx, ['a.txt'], 'b.txt');

          // Assert
          expect((await indexEntry(ctx, 'b.txt'))?.fileSize).toBe(staged.fileSize);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a tracked file rewritten with the same content a second after it was staged', () => {
    describe('When mv renames it', () => {
      it('Then the moved entry takes the stat of the file as it now stands', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(STAGED_AT_MS);
          const ctx = await seedAndStage({ 'a.txt': 'abc\n' });
          vi.setSystemTime(STAGED_AT_MS + MS_PER_SECOND);
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'abc\n');
          vi.setSystemTime(STAGED_AT_MS + 2 * MS_PER_SECOND);
          const sut = mv;

          // Act
          await sut(ctx, ['a.txt'], 'b.txt');

          // Assert
          const moved = await indexEntry(ctx, 'b.txt');
          expect(moved?.mtimeSeconds).toBe((STAGED_AT_MS + MS_PER_SECOND) / MS_PER_SECOND);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a file staged through an end-of-line conversion and rewritten with the same content a second later', () => {
    describe('When mv renames it', () => {
      it('Then the moved entry takes the stat of the file as it now stands', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(STAGED_AT_MS);
          const ctx = await seedAndStage({
            '.gitattributes': '* text eol=crlf\n',
            'a.txt': 'abc\r\n',
          });
          vi.setSystemTime(STAGED_AT_MS + MS_PER_SECOND);
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'abc\r\n');
          vi.setSystemTime(STAGED_AT_MS + 2 * MS_PER_SECOND);
          const sut = mv;

          // Act
          await sut(ctx, ['a.txt'], 'b.txt');

          // Assert
          const moved = await indexEntry(ctx, 'b.txt');
          expect(moved?.mtimeSeconds).toBe((STAGED_AT_MS + MS_PER_SECOND) / MS_PER_SECOND);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a tracked file rewritten with other content a second after it was staged', () => {
    describe('When mv renames it', () => {
      it('Then the moved entry keeps the stat it was staged with', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(STAGED_AT_MS);
          const ctx = await seedAndStage({ 'a.txt': 'abc\n' });
          const staged = await indexEntry(ctx, 'a.txt');
          vi.setSystemTime(STAGED_AT_MS + MS_PER_SECOND);
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'other content\n');
          vi.setSystemTime(STAGED_AT_MS + 2 * MS_PER_SECOND);
          const sut = mv;

          // Act
          await sut(ctx, ['a.txt'], 'b.txt');

          // Assert
          const moved = await indexEntry(ctx, 'b.txt');
          expect(moved?.mtimeSeconds).toBe(staged?.mtimeSeconds);
          expect(moved?.fileSize).toBe(staged?.fileSize);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a single file and an existing directory destination', () => {
    describe('When mv', () => {
      it('Then the file moves into the directory keeping its basename', async () => {
        // Arrange — seed a tracked dir (via a file under it) plus the mover.
        const ctx = await seedAndStage({ 'a.txt': 'a', 'dir/keep.txt': 'k' });

        // Act
        const result = await mv(ctx, ['a.txt'], 'dir');

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'dir/a.txt' }]);
        expect(await exists(ctx, 'a.txt')).toBe(false);
        expect(await readWork(ctx, 'dir/a.txt')).toBe('a');
      });
    });
  });

  describe('Given two files and an existing directory destination', () => {
    describe('When mv', () => {
      it('Then both move into the directory and moved is sorted by from', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'b.txt': 'b', 'dir/keep.txt': 'k' });

        // Act
        const result = await mv(ctx, ['b.txt', 'a.txt'], 'dir');

        // Assert
        expect(result.moved).toEqual([
          { from: 'a.txt', to: 'dir/a.txt' },
          { from: 'b.txt', to: 'dir/b.txt' },
        ]);
        expect(await exists(ctx, 'a.txt')).toBe(false);
        expect(await exists(ctx, 'b.txt')).toBe(false);
        expect(await readWork(ctx, 'dir/a.txt')).toBe('a');
        expect(await readWork(ctx, 'dir/b.txt')).toBe('b');
      });
    });
  });

  describe('Given a tracked directory', () => {
    describe('When mv renames the directory', () => {
      it('Then every entry under it is reparented and the working subtree is moved', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'old/f.txt': '1', 'old/g.txt': '2' });

        // Act
        const result = await mv(ctx, ['old'], 'new');

        // Assert
        expect(result.moved).toEqual([
          { from: 'old/f.txt', to: 'new/f.txt' },
          { from: 'old/g.txt', to: 'new/g.txt' },
        ]);
        expect(await indexEntry(ctx, 'old/f.txt')).toBeUndefined();
        expect(await indexEntry(ctx, 'new/f.txt')).toBeDefined();
        expect(await readWork(ctx, 'new/g.txt')).toBe('2');
      });
    });
  });

  describe('Given a tracked directory containing an untracked file', () => {
    describe('When mv renames the directory', () => {
      it('Then the untracked file is carried by the single working-tree rename', async () => {
        // Arrange — stage only old/f.txt; old/extra.txt is untracked but on disk.
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'old/f.txt': '1' } });
        await add(ctx, ['old/f.txt']);
        await ctx.fs.writeUtf8(work(ctx, 'old/extra.txt'), 'x');

        // Act
        await mv(ctx, ['old'], 'new');

        // Assert
        expect(await readWork(ctx, 'new/extra.txt')).toBe('x');
        expect(await exists(ctx, 'old/extra.txt')).toBe(false);
      });
    });
  });

  describe('Given a directory moved into an existing directory', () => {
    describe('When mv', () => {
      it('Then the directory is reparented under the destination keeping its name', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'src/f.txt': '1', 'dest/keep.txt': 'k' });

        // Act
        const result = await mv(ctx, ['src'], 'dest');

        // Assert
        expect(result.moved).toEqual([{ from: 'src/f.txt', to: 'dest/src/f.txt' }]);
        expect(await readWork(ctx, 'dest/src/f.txt')).toBe('1');
      });
    });
  });

  describe('Given force and a tracked destination file', () => {
    describe('When mv', () => {
      it('Then the destination is overwritten with the source blob', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'keep.txt': 'k' });
        const sourceId = (await indexEntry(ctx, 'a.txt'))?.id;

        // Act
        await mv(ctx, ['a.txt'], 'keep.txt', { force: true });

        // Assert
        expect(await indexEntry(ctx, 'a.txt')).toBeUndefined();
        expect((await indexEntry(ctx, 'keep.txt'))?.id).toBe(sourceId);
        expect(await readWork(ctx, 'keep.txt')).toBe('a');
      });
    });
  });

  describe('Given force and an on-disk untracked destination', () => {
    describe('When mv', () => {
      it('Then the untracked destination is overwritten', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(work(ctx, 'present.txt'), 'x');

        // Act
        const result = await mv(ctx, ['a.txt'], 'present.txt', { force: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'present.txt' }]);
        expect(await readWork(ctx, 'present.txt')).toBe('a');
      });
    });
  });

  describe('Given dryRun', () => {
    describe('When mv', () => {
      it('Then it returns the plan but mutates neither the index nor the working tree', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act
        const result = await mv(ctx, ['a.txt'], 'b.txt', { dryRun: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'b.txt' }]);
        expect(await exists(ctx, 'a.txt')).toBe(true);
        expect(await exists(ctx, 'b.txt')).toBe(false);
        expect(await indexEntry(ctx, 'a.txt')).toBeDefined();
        expect(await indexEntry(ctx, 'b.txt')).toBeUndefined();
      });
    });
  });

  describe('Given skipErrors and a mix of one bad and one good source', () => {
    describe('When mv', () => {
      it('Then the bad source is skipped and the good one moves', async () => {
        // Arrange — a.txt tracked; ghost.txt untracked. Into an existing dir.
        const ctx = await seedAndStage({ 'a.txt': 'a', 'dir/keep.txt': 'k' });

        // Act
        const result = await mv(ctx, ['a.txt', 'ghost.txt'], 'dir', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'dir/a.txt' }]);
        expect(result.skipped).toEqual([{ source: 'ghost.txt', reason: 'bad-source' }]);
        expect(await readWork(ctx, 'dir/a.txt')).toBe('a');
      });
    });
  });

  describe('Given an untracked source absent from the working tree', () => {
    describe('When mv', () => {
      it('Then throws MV_BAD_SOURCE carrying source and destination', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['ghost.txt'], 'z.txt'));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_BAD_SOURCE',
          source: 'ghost.txt',
          destination: 'z.txt',
        });
      });
    });

    describe('When mv into a directory', () => {
      it('Then the destination is the path inside the directory', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'dir/keep': 'k' });
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['ghost'], 'dir'));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_BAD_SOURCE',
          source: 'ghost',
          destination: 'dir/ghost',
        });
      });
    });

    describe('When mv to a path under a missing parent', () => {
      it('Then throws MV_BAD_SOURCE', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['ghost.txt'], 'missing/z'));

        // Assert
        expect(err?.data.code).toBe('MV_BAD_SOURCE');
      });
    });

    describe('When mv with dryRun', () => {
      it('Then throws MV_BAD_SOURCE', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['ghost.txt'], 'z.txt', { dryRun: true }));

        // Assert
        expect(err?.data.code).toBe('MV_BAD_SOURCE');
      });
    });
  });

  describe('Given an untracked file present on disk', () => {
    describe('When mv', () => {
      it('Then throws MV_SOURCE_NOT_TRACKED carrying source and destination', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.write(work(ctx, 'loose.txt'), new TextEncoder().encode('l'));
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['loose.txt'], 'z.txt'));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_SOURCE_NOT_TRACKED',
          source: 'loose.txt',
          destination: 'z.txt',
        });
      });
    });
  });

  describe('Given an untracked dangling symbolic link', () => {
    describe('When mv', () => {
      it('Then throws MV_SOURCE_NOT_TRACKED because the link is present', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.symlink('nowhere', work(ctx, 'dl2'));
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['dl2'], 'z'));

        // Assert
        expect(err?.data.code).toBe('MV_SOURCE_NOT_TRACKED');
      });
    });
  });

  describe('Given a directory holding no tracked member', () => {
    describe.each([
      { shape: 'only an untracked file', source: 'ud' },
      { shape: 'nothing at all', source: 'emp' },
    ])('When mv of a directory holding $shape', ({ source }) => {
      it.each([{ dryRun: false }, { dryRun: true }])(
        'Then throws MV_SOURCE_DIRECTORY_EMPTY and leaves disk untouched (dryRun $dryRun)',
        async ({ dryRun }) => {
          // Arrange
          const ctx = await seedAndStage({ f: 'f' });
          await ctx.fs.mkdir(work(ctx, 'ud'));
          await ctx.fs.write(work(ctx, 'ud/u'), new TextEncoder().encode('u'));
          await ctx.fs.mkdir(work(ctx, 'emp'));
          const sut = mv;

          // Act
          const err = await captureError(() => sut(ctx, [source], 'z', { dryRun }));

          // Assert
          expect(err?.data).toEqual({
            code: 'MV_SOURCE_DIRECTORY_EMPTY',
            source,
            destination: 'z',
          });
          expect(await exists(ctx, source)).toBe(true);
          expect(await exists(ctx, 'ud/u')).toBe(true);
          expect(await exists(ctx, 'z')).toBe(false);
        },
      );
    });

    describe('When mv with skipErrors alongside a movable file', () => {
      it('Then each is skipped as source-directory-empty and the file moves', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f', 'dir/keep': 'k' });
        await ctx.fs.mkdir(work(ctx, 'ud'));
        await ctx.fs.write(work(ctx, 'ud/u'), new TextEncoder().encode('u'));
        await ctx.fs.mkdir(work(ctx, 'emp'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['ud', 'emp', 'f'], 'dir', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'f', to: 'dir/f' }]);
        expect(result.skipped).toEqual([
          { source: 'ud', reason: 'source-directory-empty' },
          { source: 'emp', reason: 'source-directory-empty' },
        ]);
        expect(await exists(ctx, 'ud/u')).toBe(true);
        expect(await exists(ctx, 'emp')).toBe(true);
      });
    });
  });

  describe('Given an untracked symbolic link to a directory', () => {
    describe('When mv', () => {
      it('Then throws MV_SOURCE_NOT_TRACKED because a link is not a plain directory', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f' });
        await ctx.fs.mkdir(work(ctx, 'real'));
        await ctx.fs.symlink('real', work(ctx, 'shortcut'));
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['shortcut'], 'z'));

        // Assert
        expect(err?.data.code).toBe('MV_SOURCE_NOT_TRACKED');
      });
    });
  });

  describe('Given untracked, absent and tracked-then-removed sources into a directory', () => {
    describe('When mv with skipErrors', () => {
      it('Then each is skipped with its own reason and the good one moves', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f', gone: 'g', 'dir/keep': 'k' });
        await ctx.fs.rm(work(ctx, 'gone'));
        await ctx.fs.write(work(ctx, 'loose.txt'), new TextEncoder().encode('l'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['ghost', 'loose.txt', 'gone', 'f'], 'dir', {
          skipErrors: true,
        });

        // Assert
        expect(result.skipped).toEqual([
          { source: 'ghost', reason: 'bad-source' },
          { source: 'loose.txt', reason: 'source-not-tracked' },
          { source: 'gone', reason: 'bad-source' },
        ]);
        expect(result.moved).toEqual([{ from: 'f', to: 'dir/f' }]);
      });
    });
  });

  describe('Given a tracked source missing from the working tree', () => {
    describe('When mv', () => {
      it('Then throws MV_BAD_SOURCE', async () => {
        // Arrange — stage a.txt then delete it from disk.
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.rm(work(ctx, 'a.txt'));

        // Act
        const err = await expectError(() => mv(ctx, ['a.txt'], 'b.txt'), 'MV_BAD_SOURCE');

        // Assert
        if (err.data.code !== 'MV_BAD_SOURCE') throw new Error('unexpected error shape');
        expect(err.data.source).toBe('a.txt');
        expect(err.data.destination).toBe('b.txt');
      });
    });
  });

  describe('Given a tracked destination without force', () => {
    describe('When mv', () => {
      it('Then throws MV_DESTINATION_EXISTS', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'keep.txt': 'k' });

        // Act / Assert
        const err = await expectError(
          () => mv(ctx, ['a.txt'], 'keep.txt'),
          'MV_DESTINATION_EXISTS',
        );
        if (err.data.code !== 'MV_DESTINATION_EXISTS') throw new Error('unexpected error shape');
        expect(err.data.destination).toBe('keep.txt');
      });
    });
  });

  describe('Given an on-disk untracked destination without force', () => {
    describe('When mv', () => {
      it('Then throws MV_DESTINATION_EXISTS', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(work(ctx, 'present.txt'), 'x');

        // Act / Assert
        await expectError(() => mv(ctx, ['a.txt'], 'present.txt'), 'MV_DESTINATION_EXISTS');
      });
    });
  });

  describe('Given a directory source over an existing file with force', () => {
    describe('When mv', () => {
      it('Then it still throws MV_DESTINATION_EXISTS (force does not apply to directory sources)', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'dir/f.txt': '1', 'plain.txt': 'F' });

        // Act / Assert
        await expectError(
          () => mv(ctx, ['dir'], 'plain.txt', { force: true }),
          'MV_DESTINATION_EXISTS',
        );
      });
    });
  });

  describe('Given a source moved onto itself', () => {
    describe('When mv', () => {
      it('Then throws MV_INTO_SELF', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act / Assert
        const err = await expectError(() => mv(ctx, ['a.txt'], 'a.txt'), 'MV_INTO_SELF');
        if (err.data.code !== 'MV_INTO_SELF') throw new Error('unexpected error shape');
        expect(err.data.source).toBe('a.txt');
      });
    });
  });

  describe('Given a directory moved into itself', () => {
    describe('When mv', () => {
      it('Then throws MV_INTO_SELF', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'dir/f.txt': '1' });

        // Act / Assert
        await expectError(() => mv(ctx, ['dir'], 'dir/sub'), 'MV_INTO_SELF');
      });
    });
  });

  describe('Given two sources and a non-directory destination', () => {
    describe('When mv', () => {
      it('Then throws MV_DESTINATION_NOT_DIRECTORY', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'b.txt': 'b' });

        // Act / Assert
        const err = await expectError(
          () => mv(ctx, ['a.txt', 'b.txt'], 'nope.txt'),
          'MV_DESTINATION_NOT_DIRECTORY',
        );
        if (err.data.code !== 'MV_DESTINATION_NOT_DIRECTORY') throw new Error('unexpected shape');
        expect(err.data.destination).toBe('nope.txt');
      });
    });
  });

  describe('Given a trailing-slash destination whose directory is absent', () => {
    describe('When mv', () => {
      it('Then throws MV_DESTINATION_DIRECTORY_MISSING preserving the trailing slash', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act / Assert
        const err = await expectError(
          () => mv(ctx, ['a.txt'], 'missing/'),
          'MV_DESTINATION_DIRECTORY_MISSING',
        );
        if (err.data.code !== 'MV_DESTINATION_DIRECTORY_MISSING')
          throw new Error('unexpected shape');
        expect(err.data.destination).toBe('missing/');
      });
    });

    describe('When mv with skipErrors', () => {
      it('Then the file is skipped as destination-directory-missing', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a.txt'], 'missing/', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([]);
        expect(result.skipped).toEqual([
          { source: 'a.txt', reason: 'destination-directory-missing' },
        ]);
        expect(await exists(ctx, 'missing')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['a.txt@0']);
      });
    });

    describe('When mv renames a directory to it', () => {
      it('Then the directory is renamed to the path without the slash', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'missing/');

        // Assert
        expect(result.moved).toEqual([{ from: 'd/f', to: 'missing/f' }]);
        expect(await readWork(ctx, 'missing/f')).toBe('f');
        expect(await exists(ctx, 'd')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['missing/f@0']);
      });
    });
  });

  describe('Given a rename whose destination parent directory is absent', () => {
    describe('When mv', () => {
      it('Then throws MV_DESTINATION_DIRECTORY_MISSING', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act / Assert
        const err = await expectError(
          () => mv(ctx, ['a.txt'], 'sub/b.txt'),
          'MV_DESTINATION_DIRECTORY_MISSING',
        );
        if (err.data.code !== 'MV_DESTINATION_DIRECTORY_MISSING')
          throw new Error('unexpected shape');
        expect(err.data.destination).toBe('sub/b.txt');
      });
    });

    describe('When mv with skipErrors', () => {
      it('Then the file is skipped as destination-directory-missing', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a.txt'], 'sub/b.txt', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([]);
        expect(result.skipped).toEqual([
          { source: 'a.txt', reason: 'destination-directory-missing' },
        ]);
        expect(await exists(ctx, 'sub')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['a.txt@0']);
      });
    });
  });

  describe('Given a directory and a destination whose parent is absent', () => {
    describe('When mv with dryRun', () => {
      it('Then the moves are answered', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'zz/y', { dryRun: true });

        // Assert
        expect(result.moved).toEqual([
          { from: 'd/f', to: 'zz/y/f' },
          { from: 'd/g', to: 'zz/y/g' },
        ]);
        expect(await stagesOfIndex(ctx)).toEqual(['d/f@0', 'd/g@0']);
      });
    });

    describe('When mv without options', () => {
      it('Then it is refused naming the pair and nothing moves', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['d'], 'zz/y'));

        // Assert
        expect(err?.data).toEqual({
          code: 'MV_DESTINATION_DIRECTORY_MISSING',
          source: 'd',
          destination: 'zz/y',
        });
        expect(await readWork(ctx, 'd/f')).toBe('f');
        expect(await exists(ctx, 'zz')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['d/f@0']);
      });
    });

    describe('When mv with skipErrors', () => {
      it('Then the index moves, the directory is deleted and it is skipped as rename-failed', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'zz/y', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'd/f', to: 'zz/y/f' }]);
        expect(result.skipped).toEqual([{ source: 'd', reason: 'rename-failed' }]);
        expect(await stagesOfIndex(ctx)).toEqual(['zz/y/f@0']);
        expect(await exists(ctx, 'd')).toBe(false);
        expect(await exists(ctx, 'zz')).toBe(false);
      });
    });
  });

  describe('Given two sources mapping to the same target', () => {
    describe('When mv', () => {
      it('Then throws MV_MULTIPLE_SOURCES_SAME_TARGET', async () => {
        // Arrange — two distinct tracked files with the same basename under
        // different dirs, moved into one directory ⇒ collide at dir/f.txt.
        const ctx = await seedAndStage({ 'x/f.txt': '1', 'y/f.txt': '2', 'dir/keep.txt': 'k' });

        // Act / Assert
        const err = await expectError(
          () => mv(ctx, ['x/f.txt', 'y/f.txt'], 'dir'),
          'MV_MULTIPLE_SOURCES_SAME_TARGET',
        );
        if (err.data.code !== 'MV_MULTIPLE_SOURCES_SAME_TARGET')
          throw new Error('unexpected shape');
        expect(err.data.destination).toBe('dir/f.txt');
      });
    });

    describe('When mv with force', () => {
      it('Then it still throws MV_MULTIPLE_SOURCES_SAME_TARGET naming the second file', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'x/f.txt': '1', 'y/f.txt': '2', 'dir/keep.txt': 'k' });
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['x/f.txt', 'y/f.txt'], 'dir', { force: true }),
          'MV_MULTIPLE_SOURCES_SAME_TARGET',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'y/f.txt', destination: 'dir/f.txt' });
        expect(await stagesOfIndex(ctx)).toEqual(['dir/keep.txt@0', 'x/f.txt@0', 'y/f.txt@0']);
      });
    });

    describe('When mv with skipErrors', () => {
      it('Then the first moves and the second is skipped as a shared target', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'x/f.txt': '1', 'y/f.txt': '2', 'dir/keep.txt': 'k' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['x/f.txt', 'y/f.txt'], 'dir', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'x/f.txt', to: 'dir/f.txt' }]);
        expect(result.skipped).toEqual([
          { source: 'y/f.txt', reason: 'multiple-sources-same-target' },
        ]);
        expect(await readWork(ctx, 'y/f.txt')).toBe('2');
        expect(await stagesOfIndex(ctx)).toEqual(['dir/f.txt@0', 'dir/keep.txt@0', 'y/f.txt@0']);
      });
    });
  });

  describe('Given two sources mapping to one target that a file holds', () => {
    const tree = { 'x/f.txt': 'one', 'y/f.txt': 'two', 'dir/f.txt': 'old' };

    describe.each([{ skipErrors: false }, { skipErrors: true }])(
      'When mv with force and skipErrors $skipErrors',
      ({ skipErrors }) => {
        it('Then the second overwrites the first and both leave their places', async () => {
          // Arrange
          const ctx = await seedAndStage(tree);
          const second = await indexEntry(ctx, 'y/f.txt');
          const sut = mv;

          // Act
          const result = await sut(ctx, ['x/f.txt', 'y/f.txt'], 'dir', { force: true, skipErrors });

          // Assert
          expect(result).toEqual({
            moved: [
              { from: 'x/f.txt', to: 'dir/f.txt' },
              { from: 'y/f.txt', to: 'dir/f.txt' },
            ],
            skipped: [],
          });
          expect(await readWork(ctx, 'dir/f.txt')).toBe('two');
          expect((await indexEntry(ctx, 'dir/f.txt'))?.id).toBe(second?.id);
          expect(await stagesOfIndex(ctx)).toEqual(['dir/f.txt@0']);
        });
      },
    );

    describe('When mv with force and the second file edited to the text of the first', () => {
      it('Then the index keeps what the second had staged', async () => {
        // Arrange
        const ctx = await seedAndStage(tree);
        const staged = await indexEntry(ctx, 'y/f.txt');
        await ctx.fs.writeUtf8(work(ctx, 'y/f.txt'), 'one');
        const sut = mv;

        // Act
        await sut(ctx, ['x/f.txt', 'y/f.txt'], 'dir', { force: true });

        // Assert
        expect(await readWork(ctx, 'dir/f.txt')).toBe('one');
        expect((await indexEntry(ctx, 'dir/f.txt'))?.id).toBe(staged?.id);
      });
    });

    describe('When mv with skipErrors alone', () => {
      it('Then both are skipped for the taken target and nothing moves', async () => {
        // Arrange
        const ctx = await seedAndStage(tree);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['x/f.txt', 'y/f.txt'], 'dir', { skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [],
          skipped: [
            { source: 'x/f.txt', reason: 'destination-exists' },
            { source: 'y/f.txt', reason: 'destination-exists' },
          ],
        });
        expect(await readWork(ctx, 'dir/f.txt')).toBe('old');
      });
    });
  });

  describe('Given two files, the target of the second a directory', () => {
    const seedDirectoryAtTarget = async (): Promise<Context> => {
      const ctx = await seedAndStage({ a: 'a', b: 'b', 'keep/k': 'k' });
      await ctx.fs.mkdir(work(ctx, 'keep/b'));
      return ctx;
    };

    describe.each([{ dryRun: false }, { dryRun: true }])(
      'When mv with force and dryRun $dryRun',
      ({ dryRun }) => {
        it('Then it throws MV_DESTINATION_EXISTS naming the second and moves nothing', async () => {
          // Arrange
          const ctx = await seedDirectoryAtTarget();
          const sut = mv;

          // Act
          const err = await captureError(() =>
            sut(ctx, ['a', 'b'], 'keep', { force: true, dryRun }),
          );

          // Assert
          expect(err?.data).toEqual({
            code: 'MV_DESTINATION_EXISTS',
            source: 'b',
            destination: 'keep/b',
          });
          expect(await readWork(ctx, 'a')).toBe('a');
          expect(await stagesOfIndex(ctx)).toEqual(['a@0', 'b@0', 'keep/k@0']);
        });
      },
    );

    describe('When mv with force and skipErrors', () => {
      it('Then the first moves and the second is skipped as a taken destination', async () => {
        // Arrange
        const ctx = await seedDirectoryAtTarget();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a', 'b'], 'keep', { force: true, skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [{ from: 'a', to: 'keep/a' }],
          skipped: [{ source: 'b', reason: 'destination-exists' }],
        });
        expect(await readWork(ctx, 'b')).toBe('b');
      });
    });
  });

  describe('Given a file and a link to a directory at its target', () => {
    describe('When mv with force', () => {
      it('Then the file takes the place of the link', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a', 'keep/k': 'k', 'far/g': 'g' });
        await ctx.fs.symlink('../far', work(ctx, 'keep/a'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a'], 'keep', { force: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'a', to: 'keep/a' }]);
        expect(await readWork(ctx, 'keep/a')).toBe('a');
        expect((await ctx.fs.lstat(work(ctx, 'keep/a'))).isSymbolicLink).toBe(false);
      });
    });
  });

  describe('Given a link that the directory of a later file is reached through', () => {
    /** The kernel's answer, which the in-memory rename words otherwise: it names the source. */
    const refusingMissingParent = (ctx: Context): Context => ({
      ...ctx,
      fs: {
        ...ctx.fs,
        rename: async (from: string, to: string) => {
          if (!(await ctx.fs.exists(to.slice(0, to.lastIndexOf('/'))))) throw fileNotFound(from);
          return ctx.fs.rename(from, to);
        },
      },
    });

    const seedChainedLinks = async (): Promise<Context> => {
      const ctx = await seedAndStage({ 'm/k': 'mk', 'm/f': 'mf', f: 'f' });
      await ctx.fs.symlink('m', work(ctx, 'k'));
      await ctx.fs.symlink('k', work(ctx, 'l'));
      await add(ctx, ['k', 'l']);
      return refusingMissingParent(ctx);
    };

    describe('When mv with force moves the link, then the file', () => {
      it('Then the rename of the file is refused naming it, the link stays renamed and the index is unwritten', async () => {
        // Arrange
        const ctx = await seedChainedLinks();
        const before = await ctx.fs.read(indexFile(ctx));
        const sut = mv;

        // Act
        const error = await captureError(() => sut(ctx, ['k', 'f'], 'l/', { force: true }));

        // Assert
        expect(error?.data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
        expect(await ctx.fs.readlink(work(ctx, 'm/k'))).toBe('m');
        const gone = await captureError(() => ctx.fs.lstat(work(ctx, 'k')));
        expect(gone?.data.code).toBe('FILE_NOT_FOUND');
        expect([await readWork(ctx, 'f'), await readWork(ctx, 'm/f')]).toEqual(['f', 'mf']);
        expect(await ctx.fs.read(indexFile(ctx))).toEqual(before);
      });
    });

    describe('When mv with force and skipErrors moves the link, then the file', () => {
      it('Then the link is moved and the file is skipped as rename-failed', async () => {
        // Arrange
        const ctx = await seedChainedLinks();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['k', 'f'], 'l/', { force: true, skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [{ from: 'k', to: 'l/k' }],
          skipped: [{ source: 'f', reason: 'rename-failed' }],
        });
        expect([await readWork(ctx, 'f'), await readWork(ctx, 'm/f')]).toEqual(['f', 'mf']);
        expect(await stagesOfIndex(ctx)).toEqual(['f@0', 'l/k@0', 'm/f@0', 'm/k@0']);
      });
    });
  });

  describe('Given two directories without a common name for one target', () => {
    describe('When mv', () => {
      it('Then the first is renamed, the second rename is refused and the index stays', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'z/a': 'a', 'x/z/b': 'b', 'keep/k': 'k' });
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['z', 'x/z'], 'keep'));

        // Assert
        expect(err?.data).toEqual({ code: 'DIRECTORY_NOT_EMPTY', path: 'x/z' });
        expect(await readWork(ctx, 'keep/z/a')).toBe('a');
        expect(await readWork(ctx, 'x/z/b')).toBe('b');
        expect(await stagesOfIndex(ctx)).toEqual(['keep/k@0', 'x/z/b@0', 'z/a@0']);
      });
    });
  });

  describe('Given two directories with a common name for one target', () => {
    const tree = { 'z/a': '1', 'x/z/a': '2', 'keep/k': 'k' };

    describe('When mv', () => {
      it('Then it is refused naming the member of the second and nothing moves', async () => {
        // Arrange
        const ctx = await seedAndStage(tree);
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['z', 'x/z'], 'keep'));

        // Assert
        expect(err?.data).toEqual({
          code: 'MV_MULTIPLE_SOURCES_SAME_TARGET',
          source: 'x/z/a',
          destination: 'keep/z/a',
        });
        expect(await readWork(ctx, 'z/a')).toBe('1');
        expect(await readWork(ctx, 'x/z/a')).toBe('2');
        expect(await stagesOfIndex(ctx)).toEqual(['keep/k@0', 'x/z/a@0', 'z/a@0']);
      });
    });

    describe('When mv with skipErrors', () => {
      it('Then the member of the second is skipped, stays staged and keeps its directory', async () => {
        // Arrange
        const ctx = await seedAndStage(tree);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['z', 'x/z'], 'keep', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'z/a', to: 'keep/z/a' }]);
        expect(result.skipped).toEqual([
          { source: 'x/z/a', reason: 'multiple-sources-same-target' },
          { source: 'x/z', reason: 'rename-failed' },
        ]);
        expect(await readWork(ctx, 'keep/z/a')).toBe('1');
        expect(await readWork(ctx, 'x/z/a')).toBe('2');
        expect(await stagesOfIndex(ctx)).toEqual(['keep/k@0', 'keep/z/a@0', 'x/z/a@0']);
      });
    });
  });

  describe('Given a directory and something inside it as two sources', () => {
    describe('When mv', () => {
      it('Then throws MV_OVERLAPPING_SOURCES naming the child and its parent', async () => {
        // Arrange — `a` (dir) and `a/b` (its subdir) both listed as sources.
        const ctx = await seedAndStage({ 'a/b/x.txt': '1', 'a/y.txt': '2', 'dir/keep.txt': 'k' });

        // Act / Assert
        const err = await expectError(() => mv(ctx, ['a', 'a/b'], 'dir'), 'MV_OVERLAPPING_SOURCES');
        if (err.data.code !== 'MV_OVERLAPPING_SOURCES') throw new Error('unexpected shape');
        expect(err.data.child).toBe('a/b');
        expect(err.data.parent).toBe('a');
        // Atomic — nothing moved.
        expect(await exists(ctx, 'a/b/x.txt')).toBe(true);
      });
    });
  });

  describe('Given one bad source among good ones without skipErrors', () => {
    describe('When mv', () => {
      it('Then it aborts atomically — no working-tree mutation, index unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'dir/keep.txt': 'k' });

        // Act
        await expectError(() => mv(ctx, ['a.txt', 'ghost.txt'], 'dir'), 'MV_BAD_SOURCE');

        // Assert — a.txt did NOT move; nothing landed in dir.
        expect(await exists(ctx, 'a.txt')).toBe(true);
        expect(await exists(ctx, 'dir/a.txt')).toBe(false);
        expect(await indexEntry(ctx, 'a.txt')).toBeDefined();
        expect(await indexEntry(ctx, 'dir/a.txt')).toBeUndefined();
      });
    });
  });

  describe('Given a bare repo', () => {
    describe('When mv', () => {
      it('Then throws WORK_TREE_REQUIRED tagged with operation "mv"', async () => {
        // Arrange
        const ctx0 = createMemoryContext();
        await seedRepo(ctx0, {});
        const ctx = asBareContext(ctx0);

        // Act
        const err = await expectError(() => mv(ctx, ['a.txt'], 'b.txt'), 'WORK_TREE_REQUIRED');

        // Assert
        if (err.data.code !== 'WORK_TREE_REQUIRED') throw new Error('unexpected error shape');
        expect(err.data.operation).toBe('mv');
        expect(err.message).toBe('WORK_TREE_REQUIRED: operation requires a working tree: mv');
      });
    });
  });

  describe('Given a source path that escapes the repository', () => {
    describe('When mv', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act / Assert
        await expectError(() => mv(ctx, ['../escape'], 'b.txt'), 'PATHSPEC_OUTSIDE_REPO');
      });
    });
  });

  describe('Given a second source path that escapes the repository', () => {
    describe('When mv', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO naming it', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'e/z.txt': 'z' });
        const sut = mv;

        // Act
        const err = await expectError(
          () => sut(ctx, ['a.txt', '../x'], 'e'),
          'PATHSPEC_OUTSIDE_REPO',
        );

        // Assert
        expect(err.data).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: '../x' });
      });
    });
  });

  describe('Given a second source that is a directory with a trailing slash', () => {
    describe('When mv moves both sources into a directory', () => {
      it('Then both move', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'd/x.txt': 'x', 'e/z.txt': 'z' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a.txt', 'd/'], 'e');

        // Assert
        expect(result.moved).toEqual([
          { from: 'a.txt', to: 'e/a.txt' },
          { from: 'd/x.txt', to: 'e/d/x.txt' },
        ]);
        expect(await readWork(ctx, 'e/a.txt')).toBe('a');
        expect(await readWork(ctx, 'e/d/x.txt')).toBe('x');
      });
    });
  });

  describe('Given a destination path that escapes the repository', () => {
    describe('When mv', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act / Assert
        await expectError(() => mv(ctx, ['a.txt'], '../escape'), 'PATHSPEC_OUTSIDE_REPO');
      });
    });
  });

  describe('Given config.breakStaleLockMs and a stale lock', () => {
    describe('When mv', () => {
      it('Then the stale lock is broken and mv succeeds', async () => {
        // Arrange — the break window lives on config (set once at open), not on
        // a per-call mv option; the stale lock reports a far-past mtime.
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeExclusive(lockPath, new Uint8Array());
        const staleCtx: Context = {
          ...ctx,
          config: { ...ctx.config, breakStaleLockMs: 1 },
          fs: {
            ...ctx.fs,
            lstat: async (path: string) => {
              const stat = await ctx.fs.lstat(path);
              return path === lockPath ? { ...stat, mtimeMs: 0 } : stat;
            },
          },
        };

        // Act
        const result = await mv(staleCtx, ['a.txt'], 'b.txt');

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'b.txt' }]);
      });
    });
  });

  describe('Given a held lock without config.breakStaleLockMs', () => {
    describe('When mv', () => {
      it('Then it surfaces RESOURCE_LOCKED', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());

        // Act / Assert
        await expectError(() => mv(ctx, ['a.txt'], 'b.txt'), 'RESOURCE_LOCKED');
      });
    });
  });

  describe('Given a held lock and a source outside the repository', () => {
    describe('When mv', () => {
      it('Then the lock is reported and kept', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());
        const before = await snapshotFiles(ctx);
        const sut = mv;

        // Act
        const err = await expectError(() => sut(ctx, ['../x'], 'b.txt'), 'RESOURCE_LOCKED');

        // Assert
        expect(err.data).toMatchObject({ resource: 'index' });
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a held lock and no source', () => {
    describe('When mv', () => {
      it('Then the empty source list is reported before the lock', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());
        const sut = mv;

        // Act
        const err = await expectError(() => sut(ctx, [], 'b.txt'), 'EMPTY_PATHSPEC');

        // Assert
        expect(err.data).toEqual({ code: 'EMPTY_PATHSPEC' });
      });
    });
  });

  describe('Given a successful mv', () => {
    describe('When it completes', () => {
      it('Then the index lock is released (a second mv is not RESOURCE_LOCKED)', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'b.txt': 'b' });

        // Act
        await mv(ctx, ['a.txt'], 'c.txt');
        const result = await mv(ctx, ['b.txt'], 'd.txt');

        // Assert
        expect(result.moved).toEqual([{ from: 'b.txt', to: 'd.txt' }]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given an mv that throws before commit', () => {
    describe('When it rejects', () => {
      it('Then the finally block releases the lock', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'b.txt': 'b' });

        // Act — reject pre-commit (untracked source) AFTER the lock is acquired.
        await expectError(() => mv(ctx, ['ghost.txt'], 'z.txt'), 'MV_BAD_SOURCE');

        // Assert — a follow-up mv succeeds instead of RESOURCE_LOCKED.
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
        const result = await mv(ctx, ['b.txt'], 'c.txt');
        expect(result.moved).toEqual([{ from: 'b.txt', to: 'c.txt' }]);
      });
    });
  });

  describe.each(UNREADABLE_INDEXES)('Given an index holding $fault', ({ corrupt, data }) => {
    describe.each(MV_CALLS)('When mv takes $call', ({ sources, options }) => {
      it('Then it throws the fault and leaves every file as it was', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'd/x.txt': 'x' });
        await corrupt(ctx);
        const before = await snapshotFiles(ctx);
        const sut = mv;

        // Act
        const err = await expectError(() => sut(ctx, sources, 'b.txt', options), data.code);

        // Assert
        expect(err.data).toEqual(data);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given an index file that goes away after the reader saw it', () => {
    describe('When mv', () => {
      it('Then the error is tolerated and the source reads as untracked', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await ctx.fs.write(indexFile(ctx), new Uint8Array(32));
        const sut = mv;

        // Act / Assert
        await expectError(
          () => sut(withIndexGoneAtRead(ctx), ['a.txt'], 'b.txt'),
          'MV_SOURCE_NOT_TRACKED',
        );
      });
    });
  });

  describe('Given a read of the index that fails with an error of another kind', () => {
    describe('When mv', () => {
      it('Then that same error is thrown', async () => {
        // Arrange
        const fault = new Error('boom');
        const ctx = withIndexFaultUnderLock(await seedAndStage({ 'a.txt': 'a' }), fault);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a.txt'], 'b.txt').catch((error: unknown) => error);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given an index that may not be read', () => {
    describe('When mv', () => {
      it('Then the error propagates (not silently tolerated)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        const indexFile = `${ctx.layout.gitDir}/index`;
        await ctx.fs.write(indexFile, new Uint8Array(32));
        const failingCtx: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            stat: async (path: string) => {
              if (path === indexFile) {
                throw new TsgitError({ code: 'PERMISSION_DENIED', path: indexFile });
              }
              return ctx.fs.stat(path);
            },
          },
        };

        // Act / Assert
        await expectError(() => mv(failingCtx, ['a.txt'], 'b.txt'), 'PERMISSION_DENIED');
      });
    });
  });

  describe('Given a tracked directory source that is a plain file on disk', () => {
    describe('When mv', () => {
      it('Then MV_BAD_SOURCE (a directory source must be a real directory on disk)', async () => {
        // Arrange — 'd/f.txt' is tracked, so 'd' classifies as a directory source;
        // replace the working subtree with a regular file named 'd'.
        const ctx = await seedAndStage({ 'd/f.txt': '1' });
        await ctx.fs.rmRecursive(work(ctx, 'd'));
        await ctx.fs.writeUtf8(work(ctx, 'd'), 'now-a-file');

        // Act / Assert — sourceExistsOnDisk('d','directory') is false because the
        // on-disk entry is a file, not a directory.
        await expectError(() => mv(ctx, ['d'], 'dest'), 'MV_BAD_SOURCE');
      });
    });
  });

  describe('Given a tracked file source that is a directory on disk', () => {
    describe('When mv', () => {
      it('Then MV_BAD_SOURCE (a file source must be a file or symlink on disk)', async () => {
        // Arrange — 'a.txt' is tracked as a file; replace it on disk with a directory.
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.rm(work(ctx, 'a.txt'));
        await ctx.fs.mkdir(work(ctx, 'a.txt'));

        // Act / Assert — sourceExistsOnDisk('a.txt','file') is false (neither file
        // nor symlink), so the move is refused as a bad source.
        await expectError(() => mv(ctx, ['a.txt'], 'b.txt'), 'MV_BAD_SOURCE');
      });
    });
  });

  describe('Given a trailing-slash destination naming an existing directory', () => {
    describe('When mv', () => {
      it('Then the trailing slash is stripped and the file moves into the directory', async () => {
        // Arrange — destination 'dir/' must resolve to the existing 'dir' (the slash
        // stripped before the directory probe), moving 'a.txt' to 'dir/a.txt'.
        const ctx = await seedAndStage({ 'a.txt': 'a', 'dir/keep.txt': 'k' });

        // Act
        const result = await mv(ctx, ['a.txt'], 'dir/');

        // Assert
        expect(result.moved).toEqual([{ from: 'a.txt', to: 'dir/a.txt' }]);
        expect(await readWork(ctx, 'dir/a.txt')).toBe('a');
      });
    });
  });

  describe('Given reverse-ordered sources moved into a directory', () => {
    describe('When mv', () => {
      it('Then moved is sorted ascending by from, regardless of argument order', async () => {
        // Arrange — sources listed z-before-a; the result must be a-before-z.
        const ctx = await seedAndStage({ 'a.txt': 'a', 'z.txt': 'z', 'dir/keep.txt': 'k' });

        // Act
        const result = await mv(ctx, ['z.txt', 'a.txt'], 'dir');

        // Assert — pins the ascending sort (a mutant that keeps argument order would
        // yield z before a).
        expect(result.moved).toEqual([
          { from: 'a.txt', to: 'dir/a.txt' },
          { from: 'z.txt', to: 'dir/z.txt' },
        ]);
      });
    });
  });
});

describe('mv with a source string holding a lone surrogate', () => {
  describe('Given a lossy entry and its U+FFFD twin with the twin on disk', () => {
    describe('When mv names the lone-surrogate spelling', () => {
      it('Then the twin moves and the lossy entry stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { '\uFFFD.txt': 'u' } });
        const stat = await ctx.fs.lstat(work(ctx, '\uFFFD.txt'));
        const blob = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode('u'),
        });
        const entryOf = (path: FilePath): IndexEntry => ({
          ...indexEntryFromStat(stat, FILE_MODE.REGULAR, blob, path),
          fileSize: 0,
        });
        const lossy: IndexEntry = {
          ...entryOf('\uFFFD.txt' as FilePath),
          pathBytes: Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74),
        };
        const twin = entryOf('\uFFFD.txt' as FilePath);
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(
            { version: 2, entries: [twin, lossy], extensions: [], trailerSha: new Uint8Array(0) },
            ctx,
          ),
        );
        const sut = mv;

        // Act
        const result = await sut(ctx, ['\uDCFF.txt'], 'x');

        // Assert
        const index = await readIndex(ctx);
        expect(result.moved).toEqual([{ from: '\uFFFD.txt', to: 'x' }]);
        expect(index.entries.map((e) => [e.path, e.pathBytes])).toEqual([
          ['x', undefined],
          ['\uFFFD.txt', Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74)],
        ]);
      });
    });
  });
});

interface SeededRow {
  readonly path: string;
  readonly bytes?: ReadonlyArray<number>;
  readonly mode?: FileMode;
}

const seedRows = async (
  workingTree: Readonly<Record<string, string>>,
  rows: ReadonlyArray<SeededRow>,
): Promise<Context> => {
  const ctx = createMemoryContext();
  await seedRepo(ctx, { workingTree });
  const stat = await ctx.fs.lstat(work(ctx, Object.keys(workingTree)[0] as string));
  const blob = await writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: new TextEncoder().encode('b'),
  });
  const entries: IndexEntry[] = rows.map((row) => ({
    ...indexEntryFromStat(stat, row.mode ?? FILE_MODE.REGULAR, blob, row.path as FilePath),
    fileSize: 0,
    ...(row.bytes === undefined ? {} : { pathBytes: Uint8Array.from(row.bytes) }),
  }));
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync(
      { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) },
      ctx,
    ),
  );
  return ctx;
};

const indexView = async (ctx: Context) =>
  (await readIndex(ctx)).entries.map((e) => [e.path, e.pathBytes && Array.from(e.pathBytes)]);

const captureError = async (fn: () => Promise<unknown>): Promise<TsgitError | undefined> => {
  try {
    await fn();
  } catch (err) {
    return err as TsgitError;
  }
  return undefined;
};

describe('mv selecting directory members by path bytes', () => {
  describe('Given a U+FFFD directory member and a lossy entry whose bytes cross a slash', () => {
    describe('When mv moves the U+FFFD directory to .g', () => {
      it('Then only the literal member moves and the index never names a .git path', async () => {
        // Arrange
        const ctx = await seedRows({ '�/k': 'k' }, [
          { path: '�/k' },
          { path: '�/it/p', bytes: [0xff, 0x2f, 0x69, 0x74, 0x2f, 0x70] },
        ]);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['�'], '.g');

        // Assert
        expect(result.moved).toEqual([{ from: '�/k', to: '.g/k' }]);
        expect(await indexView(ctx)).toEqual([
          ['.g/k', undefined],
          ['�/it/p', [0xff, 0x2f, 0x69, 0x74, 0x2f, 0x70]],
        ]);
      });
    });
  });

  describe('Given a U+FFFD directory member and a lossy entry under the same view', () => {
    describe('When mv moves the U+FFFD directory to dst', () => {
      it('Then the lossy entry keeps its bytes and only the literal member moves', async () => {
        // Arrange
        const ctx = await seedRows({ '�/x': 'x' }, [
          { path: '�/x' },
          { path: '�/x', bytes: [0xff, 0x2f, 0x78] },
        ]);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['�'], 'dst');

        // Assert
        expect(result.moved).toEqual([{ from: '�/x', to: 'dst/x' }]);
        expect(await indexView(ctx)).toEqual([
          ['dst/x', undefined],
          ['�/x', [0xff, 0x2f, 0x78]],
        ]);
      });
    });
  });
});

describe('mv re-validating the moved path', () => {
  describe('Given a tracked symlink entry', () => {
    describe('When mv targets .gitmodules', () => {
      it('Then it rejects with the gitmodules-symlink reason and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedRows({ x: 'x' }, [{ path: 'x', mode: FILE_MODE.SYMLINK }]);
        const before = await indexView(ctx);
        const sut = mv;

        // Act
        const error = await captureError(() => sut(ctx, ['x'], '.gitmodules'));

        // Assert
        expect(error?.data).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.gitmodules' must not be a symlink",
        });
        expect(await indexView(ctx)).toEqual(before);
      });
    });
  });
});

describe('mv re-validating a tracked directory member', () => {
  describe('Given a tracked directory d holding x\\y', () => {
    describe('When mv d e runs under Windows path syntax', () => {
      it('Then it rejects with the backslash reason and nothing moves', async () => {
        // Arrange
        const ctx = await seedRows({ 'd/x\\y': 'y' }, [{ path: 'd/x\\y' }]);
        const before = await indexView(ctx);
        const sut = mv;

        // Act
        const error = await captureError(() =>
          sut({ ...ctx, windowsPathSyntax: true }, ['d'], 'e'),
        );

        // Assert
        expect(error?.data).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: 'backslash rejected under Windows path syntax',
        });
        expect(await indexView(ctx)).toEqual(before);
        expect(await exists(ctx, 'd/x\\y')).toBe(true);
        expect(await exists(ctx, 'e')).toBe(false);
      });
    });

    describe('When mv d e runs under POSIX path syntax', () => {
      it('Then it resolves and the index lists e/x\\y', async () => {
        // Arrange
        const ctx = await seedRows({ 'd/x\\y': 'y' }, [{ path: 'd/x\\y' }]);
        const sut = mv;

        // Act
        await sut(ctx, ['d'], 'e');

        // Assert
        expect((await indexView(ctx)).map(([path]) => path)).toEqual(['e/x\\y']);
      });
    });
  });
});

const seedMember = (extraMembers: Readonly<Record<string, string>> = {}): Promise<Context> =>
  seedRows({ 'd/y': 'y', ...extraMembers }, [
    { path: 'd/y' },
    { path: 'd/�', bytes: [0x64, 0x2f, 0xff] },
  ]);

describe('mv on a directory holding a lossy member', () => {
  describe('Given a lossy member in a directory whose name is too long once decoded', () => {
    const refusingDecodedNames = (ctx: Context): Context => ({
      ...ctx,
      fs: {
        ...ctx.fs,
        readdir: async (path: string) => {
          if (path.includes('\uFFFD')) throw pathTooLong(path);
          return ctx.fs.readdir(path);
        },
      },
    });

    describe('When mv renames the parent with skipErrors', () => {
      it('Then the lossy member stays and the rest moves', async () => {
        // Arrange
        const ctx = await seedRows({ 'd/y': 'y' }, [
          { path: 'd/y' },
          { path: 'd/\uFFFD/f', bytes: [0x64, 0x2f, 0xff, 0x2f, 0x66] },
        ]);
        const sut = mv;

        // Act
        const result = await sut(refusingDecodedNames(ctx), ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'd/y', to: 'e/y' }], skipped: [] });
      });
    });
  });

  describe('Given a directory on disk holding only a lossy member', () => {
    describe('When mv renames it with skipErrors', () => {
      it('Then the directory is skipped as a bad source and nothing moves', async () => {
        // Arrange
        const ctx = await seedRows({ 'd/y': 'y' }, [
          { path: 'd/\uFFFD', bytes: [0x64, 0x2f, 0xff] },
        ]);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result).toEqual({ moved: [], skipped: [{ source: 'd', reason: 'bad-source' }] });
        expect(await exists(ctx, 'd/y')).toBe(true);
      });
    });

    describe('When mv renames it without skipErrors', () => {
      it('Then it throws MV_BAD_SOURCE naming the member', async () => {
        // Arrange
        const ctx = await seedRows({ 'd/y': 'y' }, [
          { path: 'd/\uFFFD', bytes: [0x64, 0x2f, 0xff] },
        ]);
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d'], 'e'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toEqual({
          code: 'MV_BAD_SOURCE',
          source: 'd/\uFFFD',
          destination: 'e/\uFFFD',
        });
      });
    });
  });

  describe('Given d/y on disk and a lossy d/<0xff> member', () => {
    describe('When mv renames d without skipErrors', () => {
      it('Then it refuses naming the member and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedMember();
        const before = await indexView(ctx);
        const sut = mv;

        // Act
        const error = await captureError(() => sut(ctx, ['d'], 'e'));

        // Assert
        expect(error?.data).toMatchObject({
          code: 'MV_BAD_SOURCE',
          source: 'd/�',
          destination: 'e/�',
        });
        expect(await indexView(ctx)).toEqual(before);
      });
    });

    describe('When mv renames d with skipErrors', () => {
      it('Then the lossy member stays and the rest moves', async () => {
        // Arrange
        const ctx = await seedMember();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'd/y', to: 'e/y' }]);
        expect(await indexView(ctx)).toEqual([
          ['d/�', [0x64, 0x2f, 0xff]],
          ['e/y', undefined],
        ]);
      });
    });
  });
});

const withoutDirectoryRename = (ctx: Context): Context => {
  const { renameDirectory: _absent, ...fs } = ctx.fs;
  return { ...ctx, fs };
};

describe('mv — a move the file system refuses', () => {
  const failingRename = (ctx: Context, fault: TsgitError): Context => ({
    ...ctx,
    fs: {
      ...ctx.fs,
      rename: async () => {
        throw fault;
      },
    },
  });

  const failingDirectoryRename = (ctx: Context, fault: TsgitError): Context => ({
    ...ctx,
    fs: {
      ...ctx.fs,
      renameDirectory: async () => {
        throw fault;
      },
    },
  });

  describe('Given a rename the file system refuses as too long', () => {
    describe('When mv', () => {
      it('Then it names the destination and leaves the index and the source unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const refusing = failingRename(ctx, pathTooLong('/abs/a.txt'));
        const sut = mv;

        // Act
        const err = await expectError(() => sut(refusing, ['a.txt'], 'b.txt'), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual({ code: 'PATH_TOO_LONG', path: 'b.txt' });
        expect(await indexEntry(ctx, 'a.txt')).toBeDefined();
        expect(await indexEntry(ctx, 'b.txt')).toBeUndefined();
        expect(await exists(ctx, 'a.txt')).toBe(true);
      });
    });

    describe('When mv moves into a directory', () => {
      it('Then it names the target inside that directory', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'd/k': 'k' });
        const refusing = failingRename(ctx, pathTooLong('/abs/a.txt'));
        const sut = mv;

        // Act
        const err = await expectError(() => sut(refusing, ['a.txt'], 'd'), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual({ code: 'PATH_TOO_LONG', path: 'd/a.txt' });
      });
    });
  });

  describe('Given a directory move whose rename the file system refuses as too long', () => {
    describe('When mv', () => {
      it('Then it names the destination directory', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const refusing = failingDirectoryRename(ctx, pathTooLong('/abs/d'));
        const sut = mv;

        // Act
        const err = await expectError(() => sut(refusing, ['d'], 'e'), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual({ code: 'PATH_TOO_LONG', path: 'e' });
      });
    });
  });

  describe('Given a directory whose source descendant the file system refuses as too long', () => {
    const refuseDescendant = (ctx: Context, fault: TsgitError): Context => {
      const descendant = work(ctx, 'd/f');
      return {
        ...ctx,
        fs: {
          ...ctx.fs,
          lstat: async (path: string) => {
            if (path === descendant) throw fault;
            return ctx.fs.lstat(path);
          },
        },
      };
    };

    describe('When mv with renameDirectory', () => {
      it('Then the move succeeds and the index holds e/f', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const refusing = refuseDescendant(ctx, pathTooLong('/abs/d/f'));
        const sut = mv;

        // Act
        await sut(refusing, ['d'], 'e');

        // Assert
        expect(await indexEntry(ctx, 'e/f')).toBeDefined();
        expect(await exists(ctx, 'e/f')).toBe(true);
      });
    });

    describe('When mv without renameDirectory', () => {
      it('Then the refusal keeps naming that source descendant', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const fault = pathTooLong('/abs/d/f');
        const refusing = withoutDirectoryRename(refuseDescendant(ctx, fault));
        const sut = mv;

        // Act
        const outcome = sut(refusing, ['d'], 'e');

        // Assert
        await expect(outcome).rejects.toBe(fault);
      });
    });
  });

  describe('Given a directory whose source descendant lstat faults, without renameDirectory', () => {
    describe('When mv', () => {
      it('Then nothing moved and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/a': 'a', 'd/f': 'f' });
        const fault = permissionDenied(work(ctx, 'd/f'));
        const faulting = withoutDirectoryRename({
          ...ctx,
          fs: {
            ...ctx.fs,
            lstat: async (path: string) => {
              if (path === work(ctx, 'd/f')) throw fault;
              return ctx.fs.lstat(path);
            },
          },
        });
        const sut = mv;

        // Act
        const outcome = sut(faulting, ['d'], 'e');

        // Assert
        await expect(outcome).rejects.toBe(fault);
        expect(await exists(ctx, 'd/a')).toBe(true);
        expect(await exists(ctx, 'e')).toBe(false);
        expect(await indexEntry(ctx, 'd/a')).toBeDefined();
      });
    });
  });

  describe('Given a directory move whose leaf rename the file system refuses as too long', () => {
    describe('When mv without renameDirectory', () => {
      it('Then it names that leaf inside the destination', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const refusing = failingRename(withoutDirectoryRename(ctx), pathTooLong('/abs/d/f'));
        const sut = mv;

        // Act
        const err = await expectError(() => sut(refusing, ['d'], 'e'), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual({ code: 'PATH_TOO_LONG', path: 'e/f' });
      });
    });
  });

  describe('Given a directory rename refused UNSUPPORTED_OPERATION EINVAL', () => {
    describe('When mv without skipErrors', () => {
      it('Then it rejects with that very error, the index keeps d/f and the source is on disk', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const fault = unsupportedOperation('filesystem', 'EINVAL');
        const refusing = failingDirectoryRename(ctx, fault);
        const sut = mv;

        // Act
        const outcome = sut(refusing, ['d'], 'e');

        // Assert
        await expect(outcome).rejects.toBe(fault);
        expect(await indexEntry(ctx, 'd/f')).toBeDefined();
        expect(await indexEntry(ctx, 'e/f')).toBeUndefined();
        expect(await exists(ctx, 'd/f')).toBe(true);
      });
    });
  });

  describe('Given a rename the file system refuses for another reason', () => {
    describe('When mv', () => {
      it('Then it rethrows that very error', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const fault = permissionDenied('/abs/a.txt');
        const refusing: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            rename: async () => {
              throw fault;
            },
          },
        };
        const sut = mv;

        // Act
        const outcome = sut(refusing, ['a.txt'], 'b.txt');

        // Assert
        await expect(outcome).rejects.toBe(fault);
      });
    });
  });
});

describe('mv — skipErrors and a rename the file system refuses', () => {
  const failingWorkTreeRename = (
    ctx: Context,
    fault: TsgitError,
    refusedName: string,
  ): Context => ({
    ...ctx,
    fs: {
      ...ctx.fs,
      rename: async (src: string, dst: string) => {
        if (!src.startsWith(ctx.layout.gitDir) && src.endsWith(refusedName)) throw fault;
        return ctx.fs.rename(src, dst);
      },
    },
  });

  const failingDirectoryRename = (ctx: Context, fault: Error): Context => ({
    ...ctx,
    fs: {
      ...ctx.fs,
      renameDirectory: async () => {
        throw fault;
      },
    },
  });

  describe('Given a tracked directory whose rename succeeds', () => {
    describe('When mv with skipErrors', () => {
      it('Then nothing is removed recursively', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const rmRecursive = vi.fn(ctx.fs.rmRecursive.bind(ctx.fs));
        const watched: Context = { ...ctx, fs: { ...ctx.fs, rmRecursive } };
        const sut = mv;

        // Act
        const result = await sut(watched, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([]);
        expect(rmRecursive).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a tracked file whose rename refuses PATH_TOO_LONG', () => {
    describe('When mv with skipErrors', () => {
      it('Then base is skipped as rename-failed and index and disk keep base', async () => {
        // Arrange
        const ctx = await seedAndStage({ base: 'b', 'S/k': 'k' });
        const refusing = failingWorkTreeRename(ctx, pathTooLong('/abs/base'), 'base');
        const sut = mv;

        // Act
        const result = await sut(refusing, ['base'], 'S', { skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [],
          skipped: [{ source: 'base', reason: 'rename-failed' }],
        });
        expect(await indexEntry(ctx, 'base')).toBeDefined();
        expect(await indexEntry(ctx, 'S/base')).toBeUndefined();
        expect(await exists(ctx, 'base')).toBe(true);
      });
    });
  });

  describe('Given an untracked ghost and a refused base in one call', () => {
    describe('When mv with skipErrors', () => {
      it('Then skipped lists the planning skip first, then the rename skip', async () => {
        // Arrange
        const ctx = await seedAndStage({ base: 'b', 'S/k': 'k' });
        const refusing = failingWorkTreeRename(ctx, pathTooLong('/abs/base'), 'base');
        const sut = mv;

        // Act
        const result = await sut(refusing, ['ghost', 'base'], 'S', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([
          { source: 'ghost', reason: 'bad-source' },
          { source: 'base', reason: 'rename-failed' },
        ]);
      });
    });
  });

  describe('Given two files where only the first rename refuses', () => {
    describe('When mv with skipErrors', () => {
      it('Then the second moves in index and disk and the first stays', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'first.txt': '1', 'second.txt': '2', 'S/k': 'k' });
        const refusing = failingWorkTreeRename(ctx, pathTooLong('/abs/first.txt'), 'first.txt');
        const sut = mv;

        // Act
        const result = await sut(refusing, ['first.txt', 'second.txt'], 'S', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'second.txt', to: 'S/second.txt' }]);
        expect(await indexEntry(ctx, 'S/second.txt')).toBeDefined();
        expect(await exists(ctx, 'S/second.txt')).toBe(true);
        expect(await indexEntry(ctx, 'first.txt')).toBeDefined();
        expect(await exists(ctx, 'first.txt')).toBe(true);
      });
    });
  });

  describe('Given a directory whose renameDirectory refuses EINVAL', () => {
    describe('When mv with skipErrors', () => {
      it('Then the members move in the index and nothing remains at d', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/s/t': 't' });
        await ctx.fs.writeUtf8(work(ctx, 'd/u'), 'u');
        await ctx.fs.mkdir(work(ctx, 'd/emp'));
        const refusing = failingDirectoryRename(ctx, unsupportedOperation('filesystem', 'EINVAL'));
        const sut = mv;

        // Act
        const result = await sut(refusing, ['d'], 'D', { skipErrors: true });

        // Assert
        expect((await indexView(ctx)).map(([path]) => path)).toEqual(['D/f', 'D/s/t']);
        expect(result.moved).toEqual([
          { from: 'd/f', to: 'D/f' },
          { from: 'd/s/t', to: 'D/s/t' },
        ]);
        expect(result.skipped).toEqual([{ source: 'd', reason: 'rename-failed' }]);
        expect(await exists(ctx, 'd')).toBe(false);
      });
    });
  });

  describe('Given a directory holding a lossy member whose renameDirectory refuses', () => {
    describe('When mv with skipErrors', () => {
      it('Then the lossy entry stays in the index under d/ and d is not deleted', async () => {
        // Arrange
        const ctx = await seedMember();
        const refusing = failingDirectoryRename(ctx, unsupportedOperation('filesystem', 'EINVAL'));
        const sut = mv;

        // Act
        await sut(refusing, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(await indexView(ctx)).toEqual([
          ['d/�', [0x64, 0x2f, 0xff]],
          ['e/y', undefined],
        ]);
        expect(await exists(ctx, 'd/y')).toBe(true);
      });
    });
  });

  describe('Given d refusing and e renamed into d/e', () => {
    describe('When mv(d, e) into D with skipErrors', () => {
      it('Then d/e is gone too', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'e/x': 'x' });
        const stubbed: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            lstat: async (path: string) =>
              ctx.fs.lstat(path === work(ctx, 'D') ? work(ctx, 'd') : path),
            stat: async (path: string) =>
              ctx.fs.stat(path === work(ctx, 'D') ? work(ctx, 'd') : path),
            renameDirectory: async (src: string) => {
              if (src === work(ctx, 'd')) throw unsupportedOperation('filesystem', 'EINVAL');
              return ctx.fs.rename(src, work(ctx, 'd/e'));
            },
          },
        };
        const sut = mv;

        // Act
        await sut(stubbed, ['d', 'e'], 'D', { skipErrors: true });

        // Assert
        expect(await exists(ctx, 'd/e')).toBe(false);
        expect(await exists(ctx, 'd')).toBe(false);
      });
    });
  });

  describe('Given a TsgitError from renameDirectory and no skipErrors', () => {
    describe('When mv', () => {
      it('Then it rejects with that very error and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const fault = unsupportedOperation('filesystem', 'EINVAL');
        const refusing = failingDirectoryRename(ctx, fault);
        const sut = mv;

        // Act
        const outcome = sut(refusing, ['d'], 'D');

        // Assert
        await expect(outcome).rejects.toBe(fault);
        expect((await indexView(ctx)).map(([path]) => path)).toEqual(['d/f']);
      });
    });
  });

  describe('Given a plain Error from renameDirectory and skipErrors', () => {
    describe('When mv', () => {
      it('Then it rejects with that very error and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const fault = new Error('boom');
        const refusing = failingDirectoryRename(ctx, fault);
        const sut = mv;

        // Act
        const outcome = sut(refusing, ['d'], 'D', { skipErrors: true });

        // Assert
        await expect(outcome).rejects.toBe(fault);
        expect((await indexView(ctx)).map(([path]) => path)).toEqual(['d/f']);
      });
    });
  });

  describe('Given a second source whose member fails Windows path validation', () => {
    describe('When mv into t', () => {
      it('Then INVALID_INDEX_ENTRY and the first source has not moved on disk', async () => {
        // Arrange
        const seeded = await seedRows({ a: 'a', 'd/x\\y': 'y', 't/k': 'k' }, [
          { path: 'a' },
          { path: 'd/x\\y' },
        ]);
        const ctx: Context = { ...seeded, windowsPathSyntax: true };
        const sut = mv;

        // Act
        const error = await captureError(() => sut(ctx, ['a', 'd'], 't'));

        // Assert
        expect(error?.data.code).toBe('INVALID_INDEX_ENTRY');
        expect(await exists(ctx, 'a')).toBe(true);
      });
    });
  });
});

describe('mv — skipErrors and a partial entry-by-entry move', () => {
  const faultOnRename = (
    ctx: Context,
    { at, fault }: { at: number; fault: TsgitError },
  ): Context => {
    const inner = withoutDirectoryRename(ctx);
    let seen = 0;
    return {
      ...inner,
      fs: {
        ...inner.fs,
        rename: async (src: string, dst: string) => {
          if (!src.startsWith(ctx.layout.gitDir)) seen += 1;
          if (seen === at && !src.startsWith(ctx.layout.gitDir)) throw fault;
          return ctx.fs.rename(src, dst);
        },
      },
    };
  };

  // Simulates a case-insensitive host: /repo/T/D and /repo/T/d are the same directory.
  const foldingCase = (ctx: Context): Context => {
    const fold = (arg: unknown): unknown =>
      typeof arg === 'string' && arg.startsWith('/repo/T/D')
        ? `/repo/T/d${arg.slice('/repo/T/D'.length)}`
        : arg;
    const fs = new Proxy(ctx.fs, {
      get: (target, key) => {
        const member = Reflect.get(target, key, target);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => member.apply(target, args.map(fold));
      },
    });
    return { ...ctx, fs };
  };

  describe('Given d (tracked d/f, d/g, untracked d/u, empty d/emp) and a rename fault at the 2nd leaf', () => {
    describe('When mv(d, e) with skipErrors', () => {
      it('Then d is skipped, the index holds e/f and e/g and neither d nor e exists', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        await ctx.fs.writeUtf8(work(ctx, 'd/u'), 'u');
        await ctx.fs.mkdir(work(ctx, 'd/emp'));
        const faulting = faultOnRename(ctx, { at: 2, fault: permissionDenied('/abs/x') });
        const sut = mv;

        // Act
        const result = await sut(faulting, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'd', reason: 'rename-failed' }]);
        expect((await indexView(ctx)).map(([path]) => path)).toEqual(['e/f', 'e/g']);
        expect(await exists(ctx, 'd')).toBe(false);
        expect(await exists(ctx, 'e')).toBe(false);
      });
    });
  });

  describe('Given a file base whose rename writes the destination S and then throws', () => {
    describe('When mv(base, S) with skipErrors', () => {
      it('Then S keeps base bytes, base exists and the index keeps base', async () => {
        // Arrange
        const ctx = await seedAndStage({ base: 'b' });
        const writing: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            rename: async (src: string, dst: string) => {
              if (src.startsWith(ctx.layout.gitDir) || !src.endsWith('base')) {
                return ctx.fs.rename(src, dst);
              }
              await ctx.fs.writeUtf8(dst, await ctx.fs.readUtf8(src));
              throw permissionDenied('/abs/base');
            },
          },
        };
        const sut = mv;

        // Act
        const result = await sut(writing, ['base'], 'S', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'base', reason: 'rename-failed' }]);
        expect(await readWork(ctx, 'S')).toBe('b');
        expect(await exists(ctx, 'base')).toBe(true);
        expect(await indexEntry(ctx, 'base')).toBeDefined();
      });
    });
  });

  describe('Given d/y, d/z and a lossy d/<0xff> member and a rename fault at the 2nd leaf', () => {
    describe('When mv(d, e) with skipErrors', () => {
      it('Then the first leaf stays under e, the other under d, the lossy entry stays indexed and d exists', async () => {
        // Arrange
        const ctx = await seedMember({ 'd/z': 'z' });
        const faulting = faultOnRename(ctx, { at: 2, fault: permissionDenied('/abs/x') });
        const sut = mv;

        // Act
        await sut(faulting, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(await exists(ctx, 'e/y')).toBe(true);
        expect(await exists(ctx, 'd/z')).toBe(true);
        expect((await indexView(ctx)).map(([path]) => path)).toContain('d/�');
        expect(await exists(ctx, 'd')).toBe(true);
      });
    });
  });

  describe('Given x/d and y/D moved into T where T/D aliases T/d and a rename fault at the 3rd leaf', () => {
    describe('When mv(x/d, y/D) into T with skipErrors', () => {
      it('Then T/d/f survives, y/D is gone and only y/D is skipped', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'x/d/f': 'f', 'y/D/g': 'g', 'T/keep': 'k' });
        await ctx.fs.writeUtf8(work(ctx, 'y/D/u'), 'u');
        const faulting = foldingCase(
          faultOnRename(ctx, { at: 3, fault: permissionDenied('/abs/x') }),
        );
        const sut = mv;

        // Act
        const result = await sut(faulting, ['x/d', 'y/D'], 'T', { skipErrors: true });

        // Assert
        expect(await exists(ctx, 'T/d/f')).toBe(true);
        expect(await exists(ctx, 'y/D')).toBe(false);
        expect(result.skipped).toEqual([{ source: 'y/D', reason: 'rename-failed' }]);
      });
    });
  });

  describe('Given the first mkdir of /repo/e faulting', () => {
    describe('When mv(d, e) with skipErrors', () => {
      it('Then rmRecursive is called with /repo/d and never with /repo/e', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        const inner = withoutDirectoryRename(ctx);
        const rmRecursive = vi.fn(inner.fs.rmRecursive.bind(inner.fs));
        const faulting: Context = {
          ...inner,
          fs: {
            ...inner.fs,
            rmRecursive,
            mkdir: async (path: string) => {
              if (path === work(ctx, 'e')) throw permissionDenied(path);
              return inner.fs.mkdir(path);
            },
          },
        };
        const sut = mv;

        // Act
        await sut(faulting, ['d'], 'e', { skipErrors: true });

        // Assert
        const removed = rmRecursive.mock.calls.map(([path]) => path);
        expect(removed).toContain(work(ctx, 'd'));
        expect(removed).not.toContain(work(ctx, 'e'));
      });
    });
  });

  describe('Given the same fixture as the partial move and no skipErrors', () => {
    describe('When mv(d, e)', () => {
      it('Then it rejects with the fault, the index is unchanged and the partial move stays', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        const fault = permissionDenied('/abs/x');
        const faulting = faultOnRename(ctx, { at: 2, fault });
        const sut = mv;

        // Act
        const outcome = sut(faulting, ['d'], 'e');

        // Assert
        await expect(outcome).rejects.toBe(fault);
        expect((await indexView(ctx)).map(([path]) => path)).toEqual(['d/f', 'd/g']);
        expect(await exists(ctx, 'e/f')).toBe(true);
        expect(await exists(ctx, 'd/g')).toBe(true);
      });
    });
  });
});

describe('mv — a destination that differs only in case', () => {
  const aliasing = (ctx: Context, alias: string, real: string): Context => ({
    ...ctx,
    fs: {
      ...ctx.fs,
      lstat: async (path: string) => {
        const aliased = work(ctx, alias);
        const mapped =
          path === aliased || path.startsWith(`${aliased}/`)
            ? work(ctx, real) + path.slice(aliased.length)
            : path;
        return ctx.fs.lstat(mapped);
      },
      stat: async (path: string) => {
        const aliased = work(ctx, alias);
        const mapped =
          path === aliased || path.startsWith(`${aliased}/`)
            ? work(ctx, real) + path.slice(aliased.length)
            : path;
        return ctx.fs.stat(mapped);
      },
    },
  });
  const setIgnoreCase = (ctx: Context, value: string): Promise<void> =>
    updateConfigEntries(ctx, [{ section: 'core', key: 'ignorecase', value }]);

  describe('Given core.ignorecase true and F aliasing f', () => {
    describe('When mv(f, F)', () => {
      it('Then the index holds F, not f, and the disk holds F', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f' });
        await setIgnoreCase(ctx, 'true');
        const sut = mv;

        // Act
        await sut(aliasing(ctx, 'F', 'f'), ['f'], 'F');

        // Assert
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['F']);
        expect(await exists(ctx, 'F')).toBe(true);
        expect(await exists(ctx, 'f')).toBe(false);
      });
    });
  });

  describe.each([
    { label: 'false', configure: (ctx: Context) => setIgnoreCase(ctx, 'false') },
    { label: 'absent', configure: async () => undefined },
  ])('Given core.ignorecase $label and F aliasing f', ({ configure }) => {
    describe('When mv(f, F)', () => {
      it('Then it refuses MV_DESTINATION_EXISTS and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f' });
        await configure(ctx);
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(aliasing(ctx, 'F', 'f'), ['f'], 'F'),
          'MV_DESTINATION_EXISTS',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'f', destination: 'F' });
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['f']);
      });
    });
  });

  describe('Given core.ignorecase true and an untracked G that is not a case variant', () => {
    describe('When mv(f, G)', () => {
      it('Then it refuses MV_DESTINATION_EXISTS and leaves G untouched', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f' });
        await ctx.fs.writeUtf8(work(ctx, 'G'), 'g');
        await setIgnoreCase(ctx, 'true');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['f'], 'G'), 'MV_DESTINATION_EXISTS');

        // Assert
        expect(error.data).toMatchObject({ source: 'f', destination: 'G' });
        expect(await ctx.fs.readUtf8(work(ctx, 'G'))).toBe('g');
      });
    });
  });

  describe('Given core.ignorecase true, a directory a/d and A aliasing a', () => {
    describe('When mv(a/d, A)', () => {
      it('Then it refuses MV_DESTINATION_EXISTS with index and disk unchanged', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a/d/x': 'x' });
        await setIgnoreCase(ctx, 'true');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(aliasing(ctx, 'A', 'a'), ['a/d'], 'A'),
          'MV_DESTINATION_EXISTS',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'a/d', destination: 'A/d' });
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['a/d/x']);
        expect(await exists(ctx, 'a/d/x')).toBe(true);
      });
    });
  });

  describe('Given core.ignorecase true and A aliasing a', () => {
    describe('When mv(a/g, A)', () => {
      it('Then a/g moves to A/g', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a/g': 'g' });
        await setIgnoreCase(ctx, 'true');
        const sut = mv;

        // Act
        await sut(aliasing(ctx, 'A', 'a'), ['a/g'], 'A');

        // Assert
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['A/g']);
      });
    });
  });
});

describe('mv — a destination beyond a symbolic link', () => {
  const TREE = {
    f: 'f',
    g: 'g',
    'dir/a': 'a',
    'dir/b': 'b',
    'sub/keep': 'k',
    'sub/sub2/k': 'k2',
  };

  const seedLinked = async (): Promise<Context> => {
    const ctx = await seedAndStage(TREE);
    await ctx.fs.symlink('sub', work(ctx, 'inner'));
    await ctx.fs.symlink('inner', work(ctx, 'deep'));
    await ctx.fs.symlink('nowhere', work(ctx, 'dang'));
    await ctx.fs.symlink('f', work(ctx, 'pointer'));
    return ctx;
  };

  const indexPaths = async (ctx: Context): Promise<ReadonlyArray<string>> =>
    (await readIndex(ctx)).entries.map((e) => e.path);

  const failingDirectoryRename = (ctx: Context, fault: TsgitError): Context => ({
    ...ctx,
    fs: {
      ...ctx.fs,
      renameDirectory: async () => {
        throw fault;
      },
    },
  });

  describe.each([
    { label: 'a link at the parent', target: 'inner/g', opts: {} },
    { label: 'a deeper link', target: 'deep/inner/g', opts: {} },
    { label: 'a dangling link', target: 'dang/x', opts: {} },
    { label: 'a link to a file', target: 'pointer/x', opts: {} },
    { label: 'a missing path below the link', target: 'inner/absent/x', opts: {} },
    { label: 'force', target: 'inner/g', opts: { force: true } },
    { label: 'dryRun', target: 'inner/g', opts: { dryRun: true } },
  ])('Given a file and $label', ({ target, opts }) => {
    describe('When mv', () => {
      it('Then it refuses naming source and destination and changes nothing', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['f'], target, opts));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_DESTINATION_BEYOND_SYMLINK',
          source: 'f',
          destination: target,
        });
        expect(await indexPaths(ctx)).toContain('f');
        expect(await exists(ctx, 'f')).toBe(true);
      });
    });
  });

  describe('Given a directory and a link at the destination parent', () => {
    describe('When mv', () => {
      it('Then it names the first member and its repathed destination', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['dir'], 'inner/x'));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_DESTINATION_BEYOND_SYMLINK',
          source: 'dir/a',
          destination: 'inner/x/a',
        });
        expect(await exists(ctx, 'dir/a')).toBe(true);
        expect(await indexPaths(ctx)).toContain('dir/a');
      });
    });
  });

  describe('Given skipErrors and a file beyond a link', () => {
    describe.each([{ dryRun: false }, { dryRun: true }])(
      'When mv with dryRun $dryRun',
      ({ dryRun }) => {
        it('Then the file is skipped and nothing is written', async () => {
          // Arrange
          const ctx = await seedLinked();
          const sut = mv;

          // Act
          const result = await sut(ctx, ['f'], 'inner/g', { skipErrors: true, dryRun });

          // Assert
          expect(result).toEqual({
            moved: [],
            skipped: [{ source: 'f', reason: 'destination-beyond-symlink' }],
          });
          expect(await exists(ctx, 'f')).toBe(true);
          expect(await exists(ctx, 'sub/g')).toBe(false);
        });
      },
    );
  });

  describe('Given skipErrors and a directory beyond a link', () => {
    describe('When mv', () => {
      it('Then the directory is renamed, its members skip and stay indexed', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['dir'], 'inner/x', { skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [],
          skipped: [
            { source: 'dir/a', reason: 'destination-beyond-symlink' },
            { source: 'dir/b', reason: 'destination-beyond-symlink' },
          ],
        });
        expect(await indexPaths(ctx)).toEqual(expect.arrayContaining(['dir/a', 'dir/b']));
        expect(await exists(ctx, 'dir')).toBe(false);
      });
    });

    describe('When mv with dryRun', () => {
      it('Then the same result is reported and nothing is written', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['dir'], 'inner/x', { skipErrors: true, dryRun: true });

        // Assert
        expect(result.skipped.map((s) => s.source)).toEqual(['dir/a', 'dir/b']);
        expect(await exists(ctx, 'dir/a')).toBe(true);
      });
    });

    describe('When mv names a second, untracked source', () => {
      it('Then the member skips, then the untracked source', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['dir', 'ghost'], 'inner/sub2', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([]);
        expect(result.skipped).toEqual([
          { source: 'dir/a', reason: 'destination-beyond-symlink' },
          { source: 'dir/b', reason: 'destination-beyond-symlink' },
          { source: 'ghost', reason: 'bad-source' },
        ]);
      });
    });

    describe('When the directory rename is refused', () => {
      it('Then rename-failed ends the skips and the directory stays', async () => {
        // Arrange
        const ctx = await seedLinked();
        const refusing = failingDirectoryRename(ctx, pathTooLong('/abs/dir'));
        const sut = mv;

        // Act
        const result = await sut(refusing, ['dir'], 'inner/x', { skipErrors: true });

        // Assert
        expect(result.skipped.at(-1)).toEqual({ source: 'dir', reason: 'rename-failed' });
        expect(await exists(ctx, 'dir/a')).toBe(true);
        expect(await exists(ctx, 'dir/b')).toBe(true);
        expect(await exists(ctx, 'sub/x')).toBe(false);
      });
    });
  });

  describe('Given an existing destination reached through a link', () => {
    describe.each([{ force: false }, { force: true }])('When mv with force $force', ({ force }) => {
      it('Then it is reported as an existing destination', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['dir'], 'inner/keep', { force }));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_DESTINATION_EXISTS',
          source: 'dir',
          destination: 'inner/keep',
        });
      });
    });
  });

  describe('Given checks that precede the link check', () => {
    describe('When a directory moves under itself through a link', () => {
      it('Then it is MV_INTO_SELF', async () => {
        // Arrange
        const ctx = await seedAndStage(TREE);
        await ctx.fs.symlink('sub', work(ctx, 'dir/l'));
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['dir'], 'dir/l/x'));

        // Assert
        expect(err?.data.code).toBe('MV_INTO_SELF');
      });
    });

    describe('When the source is untracked but present', () => {
      it('Then it is MV_SOURCE_NOT_TRACKED', async () => {
        // Arrange
        const ctx = await seedLinked();
        await ctx.fs.writeUtf8(work(ctx, 'u'), 'u');
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['u'], 'inner/u'));

        // Assert
        expect(err?.data.code).toBe('MV_SOURCE_NOT_TRACKED');
      });
    });

    describe('When a leading component is a regular file', () => {
      it('Then it is MV_DESTINATION_DIRECTORY_MISSING', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['dir'], 'sub/keep/x'));

        // Assert
        expect(err?.data.code).toBe('MV_DESTINATION_DIRECTORY_MISSING');
      });
    });
  });

  describe('Given a file system that refuses to name the link as too long', () => {
    describe('When mv', () => {
      it('Then the scan tolerates it and the parent is reported missing', async () => {
        // Arrange
        const ctx = await seedLinked();
        const inner = work(ctx, 'inner');
        const stubbed: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            lstat: async (path: string) => {
              if (path === inner) throw pathTooLong(path);
              return ctx.fs.lstat(path);
            },
            stat: async (path: string) => {
              if (path === inner) throw pathTooLong(path);
              return ctx.fs.stat(path);
            },
          },
        };
        const sut = mv;

        // Act
        const err = await captureError(() => sut(stubbed, ['f'], 'inner/g'));

        // Assert
        expect(err?.data.code).toBe('MV_DESTINATION_DIRECTORY_MISSING');
      });
    });
  });

  describe('Given a trailing slash on a destination beyond a link', () => {
    describe('When a file moves to a linked directory', () => {
      it('Then the destination is the joined path', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['f'], 'inner/'));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_DESTINATION_BEYOND_SYMLINK',
          source: 'f',
          destination: 'inner/f',
        });
      });
    });

    describe('When skipErrors moves a directory to a linked directory', () => {
      it('Then the directory is renamed and its members skip', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['dir'], 'inner/', { skipErrors: true });

        // Assert
        expect(result.skipped.map((s) => s.source)).toEqual(['dir/a', 'dir/b']);
        expect(await exists(ctx, 'dir')).toBe(false);
      });
    });

    describe.each([{ link: 'dang' }, { link: 'pointer' }])(
      'When the destination is $link/',
      ({ link }) => {
        it('Then it is MV_DESTINATION_DIRECTORY_MISSING naming the slash form', async () => {
          // Arrange
          const ctx = await seedLinked();
          const sut = mv;

          // Act
          const err = await captureError(() => sut(ctx, ['f'], `${link}/`));

          // Assert
          expect(err?.data).toMatchObject({
            code: 'MV_DESTINATION_DIRECTORY_MISSING',
            destination: `${link}/`,
          });
        });
      },
    );

    describe('When two files move to a link without the slash', () => {
      it('Then it is MV_DESTINATION_NOT_DIRECTORY', async () => {
        // Arrange
        const ctx = await seedLinked();
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['f', 'g'], 'inner'));

        // Assert
        expect(err?.data.code).toBe('MV_DESTINATION_NOT_DIRECTORY');
      });
    });
  });
});

describe('mv — an existing destination through a link and the index replacement', () => {
  const TREE = { f: 'F', dir: 'D', 'sub/keep': 'K' };

  const seedLinked = async (trackLink: boolean): Promise<Context> => {
    const ctx = await seedAndStage(TREE);
    await ctx.fs.symlink('sub', work(ctx, 'inner'));
    if (trackLink) await add(ctx, ['inner']);
    return ctx;
  };

  const indexPaths = async (ctx: Context): Promise<ReadonlyArray<string>> =>
    (await readIndex(ctx)).entries.map((e) => e.path);

  describe.each([{ tracked: true }, { tracked: false }])(
    'Given a file and an existing destination through a link (link tracked $tracked)',
    ({ tracked }) => {
      describe('When mv without force', () => {
        it('Then it refuses MV_DESTINATION_EXISTS and changes nothing', async () => {
          // Arrange
          const ctx = await seedLinked(tracked);
          const before = await indexPaths(ctx);
          const sut = mv;

          // Act
          const err = await captureError(() => sut(ctx, ['f'], 'inner/keep'));

          // Assert
          expect(err?.data).toMatchObject({
            code: 'MV_DESTINATION_EXISTS',
            source: 'f',
            destination: 'inner/keep',
          });
          expect(await indexPaths(ctx)).toEqual(before);
          expect(await exists(ctx, 'f')).toBe(true);
          expect(await readWork(ctx, 'sub/keep')).toBe('K');
        });
      });

      describe('When mv with force', () => {
        it('Then the file replaces the target and the index holds both paths', async () => {
          // Arrange
          const ctx = await seedLinked(tracked);
          const moved = await indexEntry(ctx, 'f');
          const original = await indexEntry(ctx, 'sub/keep');
          const sut = mv;

          // Act
          const result = await sut(ctx, ['f'], 'inner/keep', { force: true });

          // Assert
          expect(result).toEqual({ moved: [{ from: 'f', to: 'inner/keep' }], skipped: [] });
          expect(await indexEntry(ctx, 'f')).toBeUndefined();
          expect(await indexEntry(ctx, 'inner')).toBeUndefined();
          expect((await indexEntry(ctx, 'inner/keep'))?.id).toBe(moved?.id);
          expect((await indexEntry(ctx, 'inner/keep'))?.mode).toBe(moved?.mode);
          expect((await indexEntry(ctx, 'sub/keep'))?.id).toBe(original?.id);
          expect(await exists(ctx, 'f')).toBe(false);
          expect((await ctx.fs.lstat(work(ctx, 'inner'))).isSymbolicLink).toBe(true);
        });
      });
    },
  );

  describe('Given skipErrors and an existing destination through a link', () => {
    describe('When mv', () => {
      it('Then the file is skipped as destination-exists', async () => {
        // Arrange
        const ctx = await seedLinked(true);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['f'], 'inner/keep', { skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [],
          skipped: [{ source: 'f', reason: 'destination-exists' }],
        });
      });
    });
  });

  describe('Given dryRun, force and an existing destination through a link', () => {
    describe('When mv', () => {
      it('Then the move is reported and nothing is written', async () => {
        // Arrange
        const ctx = await seedLinked(true);
        const before = await indexPaths(ctx);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['f'], 'inner/keep', { force: true, dryRun: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'f', to: 'inner/keep' }], skipped: [] });
        expect(await indexPaths(ctx)).toEqual(before);
        expect(await exists(ctx, 'f')).toBe(true);
      });
    });
  });

  describe('Given skipErrors, force and an existing destination through a link', () => {
    describe('When mv', () => {
      it('Then the file replaces the target as it does without skipErrors', async () => {
        // Arrange
        const ctx = await seedLinked(true);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['f'], 'inner/keep', { skipErrors: true, force: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'f', to: 'inner/keep' }], skipped: [] });
        expect(await readWork(ctx, 'sub/keep')).toBe('F');
        expect(await indexEntry(ctx, 'inner')).toBeUndefined();
      });
    });
  });

  describe('Given dryRun without force and an existing destination through a link', () => {
    describe('When mv', () => {
      it('Then it refuses MV_DESTINATION_EXISTS and changes nothing', async () => {
        // Arrange
        const ctx = await seedLinked(true);
        const before = await indexPaths(ctx);
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['f'], 'inner/keep', { dryRun: true }));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_DESTINATION_EXISTS',
          source: 'f',
          destination: 'inner/keep',
        });
        expect(await indexPaths(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a tracked link two levels down', () => {
    describe('When a file is forced onto a path through it', () => {
      it('Then that link leaves the index and the shallower link stays', async () => {
        // Arrange
        const ctx = await seedLinked(true);
        await ctx.fs.mkdir(work(ctx, 'deep'));
        await ctx.fs.mkdir(work(ctx, 'deep/real'));
        await ctx.fs.symlink('../../sub', work(ctx, 'deep/real/dl'));
        await add(ctx, ['deep/real/dl']);
        const sut = mv;

        // Act
        await sut(ctx, ['f'], 'deep/real/dl/keep', { force: true });

        // Assert
        const paths = await indexPaths(ctx);
        expect(paths).not.toContain('deep/real/dl');
        expect(paths).toContain('deep/real/dl/keep');
        expect(paths).toContain('inner');
      });
    });
  });

  describe('Given a parent that is a regular file', () => {
    describe('When mv', () => {
      it('Then the parent is reported missing', async () => {
        // Arrange
        const ctx = await seedLinked(true);
        const sut = mv;

        // Act
        const err = await captureError(() => sut(ctx, ['f'], 'dir/x'));

        // Assert
        expect(err?.data).toMatchObject({
          code: 'MV_DESTINATION_DIRECTORY_MISSING',
          source: 'f',
          destination: 'dir/x',
        });
      });
    });
  });

  describe('Given index entries beneath a path that is a file on disk', () => {
    describe('When a file is forced onto it', () => {
      it('Then the entries beneath leave the index', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'F', 'x/y': 'Y' });
        await ctx.fs.rmRecursive(work(ctx, 'x'));
        await ctx.fs.writeUtf8(work(ctx, 'x'), 'X');
        const sut = mv;

        // Act
        await sut(ctx, ['f'], 'x', { force: true });

        // Assert
        expect(await indexPaths(ctx)).toEqual(['x']);
      });
    });
  });

  describe('Given a file in the index whose path is a directory on disk', () => {
    const drifted = async (): Promise<Context> => {
      const ctx = await seedAndStage({ f: 'F', t: 'T', 'dir/a': 'A' });
      await ctx.fs.rm(work(ctx, 't'));
      await ctx.fs.mkdir(work(ctx, 't'));
      await ctx.fs.writeUtf8(work(ctx, 't/keep'), 'KEEP');
      return ctx;
    };

    describe('When a file is forced beneath it', () => {
      it('Then the leading file leaves the index', async () => {
        // Arrange
        const ctx = await drifted();
        const sut = mv;

        // Act
        await sut(ctx, ['f'], 't/keep', { force: true });

        // Assert
        expect(await indexPaths(ctx)).toEqual(['dir/a', 't/keep']);
      });
    });

    describe('When a directory moves beneath it', () => {
      it('Then the leading file leaves the index', async () => {
        // Arrange
        const ctx = await drifted();
        const sut = mv;

        // Act
        await sut(ctx, ['dir'], 't/d');

        // Assert
        expect(await indexPaths(ctx)).toEqual(['f', 't/d/a']);
      });
    });

    describe('When a file moves beneath it without force', () => {
      it('Then the leading file leaves the index', async () => {
        // Arrange
        const ctx = await drifted();
        const sut = mv;

        // Act
        await sut(ctx, ['f'], 't/new');

        // Assert
        expect(await indexPaths(ctx)).toEqual(['dir/a', 't/new']);
      });
    });
  });

  describe('Given a directory moved into an empty target', () => {
    describe('When mv', () => {
      it('Then every member is listed and indexed', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'dir/a': 'A', 'dir/b': 'B' });
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['dir'], 'e');

        // Assert
        expect(result.moved).toEqual([
          { from: 'dir/a', to: 'e/dir/a' },
          { from: 'dir/b', to: 'e/dir/b' },
        ]);
        expect(await indexPaths(ctx)).toEqual(['e/dir/a', 'e/dir/b']);
      });
    });
  });
});

describe('mv — a skipped file whose index entry another move replaces', () => {
  describe('Given D/b/k and b tracked, D/b made a link, and force with skipErrors', () => {
    describe('When mv(b, D/b/k) into D/', () => {
      it('Then it does not throw, D/b replaces D/b/k in the index and the link target stays', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'D/b/k': 'k', b: 'b', 'real/k': 'k', 'real/x': 'x' });
        await ctx.fs.rmRecursive(work(ctx, 'D/b'));
        await ctx.fs.symlink('../real', work(ctx, 'D/b'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['b', 'D/b/k'], 'D/', { skipErrors: true, force: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'b', to: 'D/b' }]);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual([
          'D/b',
          'real/k',
          'real/x',
        ]);
        expect(await readWork(ctx, 'real/x')).toBe('x');
      });
    });
  });
});

describe('mv on a lossy member of a directory beyond a symbolic link', () => {
  describe('Given d/y, a lossy d/<0xff> member and a link standing at the destination parent', () => {
    describe('When mv moves d beyond the link with skipErrors', () => {
      it('Then only the addressable member is reported skipped', async () => {
        // Arrange
        const ctx = await seedRows({ 'd/y': 'y', 'sub/keep': 'k' }, [
          { path: 'd/y' },
          { path: 'd/�', bytes: [0x64, 0x2f, 0xff] },
        ]);
        await ctx.fs.symlink('sub', work(ctx, 'inner'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'inner/x', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'd/y', reason: 'destination-beyond-symlink' }]);
        expect(result.moved).toEqual([]);
      });
    });
  });
});

describe('mv — a partial move of a directory beyond a symbolic link without renameDirectory', () => {
  describe('Given dir/a and dir/b, lnk -> sub and a rename fault at the 2nd leaf', () => {
    describe('When mv(dir, lnk/x) with skipErrors', () => {
      it('Then what was moved beyond the link is kept', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'dir/a': 'a', 'dir/b': 'b', 'sub/keep': 'k' });
        await ctx.fs.symlink('sub', work(ctx, 'lnk'));
        const inner = withoutDirectoryRename(ctx);
        let seen = 0;
        const faulting: Context = {
          ...inner,
          fs: {
            ...inner.fs,
            rename: async (src: string, dst: string) => {
              seen += 1;
              if (seen === 2) throw permissionDenied('/abs/x');
              return ctx.fs.rename(src, dst);
            },
          },
        };
        const sut = mv;

        // Act
        await sut(faulting, ['dir'], 'lnk/x', { skipErrors: true });

        // Assert
        expect(await readWork(ctx, 'sub/x/a')).toBe('a');
        expect(await readWork(ctx, 'dir/b')).toBe('b');
      });
    });
  });
});

describe('mv — a source written with a trailing slash', () => {
  describe('Given a tracked directory', () => {
    describe("When mv(['dir/'], 'x')", () => {
      it('Then the directory moves as git moves it', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'dir/a': 'a' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['dir/'], 'x');

        // Assert
        expect(result.moved).toEqual([{ from: 'dir/a', to: 'x/a' }]);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['x/a']);
      });
    });
  });

  describe('Given a tracked file', () => {
    describe("When mv(['file/'], 'x')", () => {
      it('Then the file moves as git moves it', async () => {
        // Arrange
        const ctx = await seedAndStage({ file: 'f' });
        const sut = mv;

        // Act
        const result = await sut(ctx, ['file/'], 'x');

        // Assert
        expect(result.moved).toEqual([{ from: 'file', to: 'x' }]);
      });
    });
  });

  describe('Given an empty directory', () => {
    describe("When mv(['emp/'], 'x')", () => {
      it('Then it refuses MV_SOURCE_DIRECTORY_EMPTY naming the source without its slash', async () => {
        // Arrange
        const ctx = await seedAndStage({ f: 'f' });
        await ctx.fs.mkdir(work(ctx, 'emp'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['emp/'], 'x'), 'MV_SOURCE_DIRECTORY_EMPTY');

        // Assert
        expect(error.data).toMatchObject({ source: 'emp', destination: 'x' });
      });
    });
  });
});

/** Replaces the staged entry of each path with its three conflict stages, as a stopped merge leaves it. */
const leaveUnmerged = async (ctx: Context, ...paths: ReadonlyArray<string>): Promise<void> => {
  const { entries } = await readIndex(ctx);
  const staged = entries.flatMap((entry) =>
    paths.includes(entry.path)
      ? ([1, 2, 3] as const).map((stage) => ({ ...entry, flags: { ...entry.flags, stage } }))
      : [entry],
  );
  const lock = await acquireIndexLock(ctx);
  await lock.commit(staged, 'update');
};

const stagesOfIndex = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await readIndex(ctx)).entries.map((entry) => `${entry.path}@${entry.flags.stage}`);

describe('mv — an index holding unmerged paths', () => {
  describe('Given an unmerged c beside a clean keep', () => {
    describe('When mv renames keep', () => {
      it('Then the three stages of c stay', async () => {
        // Arrange
        const ctx = await seedAndStage({ keep: 'k', c: 'c' });
        await leaveUnmerged(ctx, 'c');
        const sut = mv;

        // Act
        await sut(ctx, ['keep'], 'keep2');

        // Assert
        expect(await stagesOfIndex(ctx)).toEqual(['c@1', 'c@2', 'c@3', 'keep2@0']);
      });
    });
  });

  describe('Given an unmerged source', () => {
    describe('When mv renames it without skipErrors', () => {
      it('Then it throws MV_SOURCE_CONFLICTED naming the source and the destination', async () => {
        // Arrange
        const ctx = await seedAndStage({ c: 'c' });
        await leaveUnmerged(ctx, 'c');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['c'], 'c2'), 'MV_SOURCE_CONFLICTED');

        // Assert
        expect(error.data).toMatchObject({ source: 'c', destination: 'c2' });
        expect(await exists(ctx, 'c')).toBe(true);
        expect(await stagesOfIndex(ctx)).toEqual(['c@1', 'c@2', 'c@3']);
      });
    });

    describe('When mv renames it with skipErrors', () => {
      it('Then it skips the source as conflicted and moves nothing', async () => {
        // Arrange
        const ctx = await seedAndStage({ c: 'c' });
        await leaveUnmerged(ctx, 'c');
        const sut = mv;

        // Act
        const result = await sut(ctx, ['c'], 'c2', { skipErrors: true });

        // Assert
        expect(result).toEqual({ moved: [], skipped: [{ source: 'c', reason: 'conflicted' }] });
        expect(await exists(ctx, 'c')).toBe(true);
        expect(await exists(ctx, 'c2')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['c@1', 'c@2', 'c@3']);
      });
    });
  });

  describe('Given a directory holding an unmerged member and a clean one', () => {
    describe('When mv renames it without skipErrors', () => {
      it('Then it throws MV_SOURCE_CONFLICTED naming the unmerged member', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'other/o1': 'one', 'other/o2': 'two' });
        await leaveUnmerged(ctx, 'other/o2');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['other'], 'other2'),
          'MV_SOURCE_CONFLICTED',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'other/o2', destination: 'other2/o2' });
        expect(await exists(ctx, 'other/o1')).toBe(true);
      });
    });

    describe('When mv renames it with skipErrors', () => {
      it('Then the directory moves on disk, the clean member moves and the stages stay at the old path', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'other/o1': 'one', 'other/o2': 'two' });
        await leaveUnmerged(ctx, 'other/o2');
        const sut = mv;

        // Act
        const result = await sut(ctx, ['other'], 'other2', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'other/o1', to: 'other2/o1' }]);
        expect(await exists(ctx, 'other2/o2')).toBe(true);
        expect(await stagesOfIndex(ctx)).toEqual([
          'other/o2@1',
          'other/o2@2',
          'other/o2@3',
          'other2/o1@0',
        ]);
      });
    });
  });

  describe('Given an unmerged destination absent from the work tree', () => {
    describe('When mv renames a clean file onto it', () => {
      it('Then it moves without force and c is at stage 0', async () => {
        // Arrange
        const ctx = await seedAndStage({ keep: 'k', c: 'c' });
        await leaveUnmerged(ctx, 'c');
        await ctx.fs.rm(work(ctx, 'c'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['keep'], 'c');

        // Assert
        expect(result.moved).toEqual([{ from: 'keep', to: 'c' }]);
        expect(await readWork(ctx, 'c')).toBe('k');
        expect(await stagesOfIndex(ctx)).toEqual(['c@0']);
      });
    });
  });
});

const BACKSLASH_ENDS = [
  {
    end: 'the source',
    tree: { 'a\\b': 'a' },
    sources: ['a\\b'],
    destination: 'z',
    moved: [{ from: 'a\\b', to: 'z' }],
    refused: 'a\\b',
  },
  {
    end: 'the destination',
    tree: { k: 'k' },
    sources: ['k'],
    destination: 'a\\b',
    moved: [{ from: 'k', to: 'a\\b' }],
    refused: 'a\\b',
  },
  {
    end: 'a second source',
    tree: { a: 'a', 'c\\d': 'c', 'e/z': 'z' },
    sources: ['a', 'c\\d'],
    destination: 'e',
    moved: [
      { from: 'a', to: 'e/a' },
      { from: 'c\\d', to: 'e/c\\d' },
    ],
    refused: 'c\\d',
  },
];

describe('mv on a name holding a backslash', () => {
  describe.each(BACKSLASH_ENDS)(
    'Given a tracked file whose name holds a backslash, as $end',
    ({ tree, sources, destination, moved, refused }) => {
      describe('When mv runs on a POSIX host', () => {
        it('Then it moves', async () => {
          // Arrange
          const ctx = await seedAndStage(tree);
          const sut = mv;

          // Act
          const result = await sut(ctx, sources, destination);

          // Assert
          expect(result.moved).toEqual(moved);
          for (const { from, to } of moved) {
            expect(await exists(ctx, from)).toBe(false);
            expect(await exists(ctx, to)).toBe(true);
          }
        });
      });

      describe('When mv runs under Windows path syntax', () => {
        it('Then it is refused naming the path and nothing moves', async () => {
          // Arrange
          const seeded = await seedAndStage(tree);
          const ctx: Context = { ...seeded, windowsPathSyntax: true };
          const before = await indexView(ctx);
          const sut = mv;

          // Act
          const error = await captureError(() => sut(ctx, sources, destination));

          // Assert
          expect(error?.data).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: refused });
          expect(await indexView(ctx)).toEqual(before);
          for (const path of Object.keys(tree)) expect(await exists(ctx, path)).toBe(true);
        });
      });
    },
  );

  describe('Given a tracked file and a destination name holding a tab', () => {
    describe('When mv runs under Windows path syntax', () => {
      it('Then it moves', async () => {
        // Arrange
        const seeded = await seedAndStage({ k: 'k' });
        const ctx: Context = { ...seeded, windowsPathSyntax: true };
        const sut = mv;

        // Act
        const result = await sut(ctx, ['k'], 't\tb');

        // Assert
        expect(result.moved).toEqual([{ from: 'k', to: 't\tb' }]);
      });
    });
  });
});

describe('mv — named sources and the members of a moved directory', () => {
  describe('Given a directory holding a conflicted member and an absent source', () => {
    describe('When mv moves both into a directory', () => {
      it('Then it throws MV_BAD_SOURCE naming the absent source', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g', 'keep/k': 'k' });
        await leaveUnmerged(ctx, 'd/f');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d', 'nosuch'], 'keep'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toMatchObject({ source: 'nosuch', destination: 'keep/nosuch' });
      });
    });
  });

  describe('Given a tracked member absent from disk', () => {
    const seedAbsentMember = async (): Promise<Context> => {
      const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
      await ctx.fs.rm(work(ctx, 'd/f'));
      return ctx;
    };

    describe.each([
      { call: 'renames its directory', options: {} },
      { call: 'renames its directory with dryRun', options: { dryRun: true } },
    ])('When mv $call', ({ options }) => {
      it('Then it throws MV_BAD_SOURCE naming the member and nothing moves', async () => {
        // Arrange
        const ctx = await seedAbsentMember();
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d'], 'e', options), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toMatchObject({ source: 'd/f', destination: 'e/f' });
        expect(await exists(ctx, 'd/g')).toBe(true);
        expect(await exists(ctx, 'e')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['d/f@0', 'd/g@0']);
      });
    });

    describe('When mv renames its directory with skipErrors', () => {
      it('Then the rest moves and the member stays in the index as a bad source', async () => {
        // Arrange
        const ctx = await seedAbsentMember();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result.moved).toEqual([{ from: 'd/g', to: 'e/g' }]);
        expect(result.skipped).toEqual([{ source: 'd/f', reason: 'bad-source' }]);
        expect(await stagesOfIndex(ctx)).toEqual(['d/f@0', 'e/g@0']);
      });
    });
  });

  describe('Given an unmerged member absent from disk', () => {
    describe('When mv renames its directory', () => {
      it('Then it throws MV_BAD_SOURCE rather than the conflict', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        await leaveUnmerged(ctx, 'd/f');
        await ctx.fs.rm(work(ctx, 'd/f'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d'], 'e'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toMatchObject({ source: 'd/f', destination: 'e/f' });
      });
    });
  });

  describe('Given a member the listing spells in another way', () => {
    const withoutListed = (ctx: Context, name: string): Context => ({
      ...ctx,
      fs: {
        ...ctx.fs,
        readdir: async (path: string) =>
          (await ctx.fs.readdir(path)).filter((entry) => entry.name !== name),
      },
    });

    describe('When mv renames its directory', () => {
      it('Then it moves', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        const sut = mv;

        // Act
        const result = await sut(withoutListed(ctx, 'f'), ['d'], 'e');

        // Assert
        expect(result.moved).toEqual([
          { from: 'd/f', to: 'e/f' },
          { from: 'd/g', to: 'e/g' },
        ]);
        expect(result.skipped).toEqual([]);
      });
    });

    describe('When mv renames its directory and the member is a directory at a tracked file', () => {
      it('Then it throws MV_BAD_SOURCE naming the member', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        await ctx.fs.rm(work(ctx, 'd/f'));
        await ctx.fs.mkdir(work(ctx, 'd/f'));
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(withoutListed(ctx, 'f'), ['d'], 'e'),
          'MV_BAD_SOURCE',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'd/f', destination: 'e/f' });
      });
    });
  });

  describe('Given an absent skip-worktree member', () => {
    describe('When mv renames its directory', () => {
      it('Then the entry moves in the index and nothing is skipped', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        await markSkipWorktree(ctx, 'd/f');
        await ctx.fs.rm(work(ctx, 'd/f'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e');

        // Assert
        expect(result.skipped).toEqual([]);
        expect(await stagesOfIndex(ctx)).toEqual(['e/f@0', 'e/g@0']);
      });
    });
  });

  describe('Given a directory standing at a tracked file', () => {
    const putDirectoryAt = async (ctx: Context, path: string): Promise<void> => {
      await ctx.fs.rm(work(ctx, path));
      await ctx.fs.mkdir(work(ctx, path));
    };

    describe('When mv renames its parent with skipErrors', () => {
      it('Then it throws MV_BAD_SOURCE naming the member and nothing moves', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        await putDirectoryAt(ctx, 'd/f');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['d'], 'e', { skipErrors: true }),
          'MV_BAD_SOURCE',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'd/f', destination: 'e/f' });
        expect(await exists(ctx, 'e')).toBe(false);
        expect(await stagesOfIndex(ctx)).toEqual(['d/f@0', 'd/g@0']);
      });
    });

    describe('When mv names the file itself with skipErrors', () => {
      it('Then it throws MV_BAD_SOURCE naming the source', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a' });
        await putDirectoryAt(ctx, 'a');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['a'], 'b', { skipErrors: true }),
          'MV_BAD_SOURCE',
        );

        // Assert
        expect(error.data).toMatchObject({ source: 'a', destination: 'b' });
      });
    });
  });

  describe('Given a directory standing at an unmerged member', () => {
    describe('When mv renames its parent with skipErrors', () => {
      it('Then it skips the member as conflicted', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f', 'd/g': 'g' });
        await leaveUnmerged(ctx, 'd/f');
        await ctx.fs.rm(work(ctx, 'd/f'));
        await ctx.fs.mkdir(work(ctx, 'd/f'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'd/f', reason: 'conflicted' }]);
        expect(result.moved).toEqual([{ from: 'd/g', to: 'e/g' }]);
      });
    });
  });

  describe('Given a directory standing at an unmerged file', () => {
    describe('When mv names it with skipErrors', () => {
      it('Then it skips the source as bad', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a' });
        await leaveUnmerged(ctx, 'a');
        await ctx.fs.rm(work(ctx, 'a'));
        await ctx.fs.mkdir(work(ctx, 'a'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a'], 'b', { skipErrors: true });

        // Assert
        expect(result).toEqual({ moved: [], skipped: [{ source: 'a', reason: 'bad-source' }] });
      });
    });
  });

  describe('Given a gitlink member with its directory on disk', () => {
    describe('When mv renames its parent', () => {
      it('Then the gitlink moves with it', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const { entries } = await readIndex(ctx);
        const gitlinks = entries.map((entry) => ({
          ...entry,
          path: 'd/sub' as FilePath,
          mode: FILE_MODE.GITLINK,
        }));
        const lock = await acquireIndexLock(ctx);
        await lock.commit([...entries, ...gitlinks], 'update');
        await ctx.fs.mkdir(work(ctx, 'd/sub'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e');

        // Assert
        expect(result.moved).toEqual([
          { from: 'd/f', to: 'e/f' },
          { from: 'd/sub', to: 'e/sub' },
        ]);
      });
    });
  });

  describe('Given a directory standing at a tracked source and a destination on disk', () => {
    describe('When mv names it', () => {
      it('Then it throws MV_DESTINATION_EXISTS', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a', 'keep/x': 'x' });
        await ctx.fs.rm(work(ctx, 'a'));
        await ctx.fs.mkdir(work(ctx, 'a'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['a'], 'keep/x'), 'MV_DESTINATION_EXISTS');

        // Assert
        expect(error.data).toMatchObject({ source: 'a', destination: 'keep/x' });
      });
    });
  });

  describe('Given an untracked file', () => {
    describe('When mv moves it onto itself', () => {
      it('Then it throws MV_INTO_SELF before asking the index', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a' });
        await ctx.fs.writeUtf8(work(ctx, 'u'), 'u');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['u'], 'u'), 'MV_INTO_SELF');

        // Assert
        expect(error.data).toMatchObject({ source: 'u', destination: 'u' });
      });
    });
  });

  describe('Given an unmerged member sorting before an absent one', () => {
    const seedBoth = async (): Promise<Context> => {
      const ctx = await seedAndStage({ 'd/a': 'a', 'd/b': 'b', 'd/c': 'c' });
      await leaveUnmerged(ctx, 'd/a');
      await ctx.fs.rm(work(ctx, 'd/b'));
      return ctx;
    };

    describe('When mv renames their directory', () => {
      it('Then it refuses the first member in index order', async () => {
        // Arrange
        const ctx = await seedBoth();
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d'], 'e'), 'MV_SOURCE_CONFLICTED');

        // Assert
        expect(error.data).toMatchObject({ source: 'd/a', destination: 'e/a' });
      });
    });

    describe('When mv renames their directory with skipErrors', () => {
      it('Then it skips both members in index order', async () => {
        // Arrange
        const ctx = await seedBoth();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([
          { source: 'd/a', reason: 'conflicted' },
          { source: 'd/b', reason: 'bad-source' },
        ]);
      });
    });
  });

  describe('Given a directory that refuses to be listed', () => {
    const refusingListing = (ctx: Context, fault: TsgitError): Context => ({
      ...ctx,
      fs: {
        ...ctx.fs,
        readdir: async () => {
          throw fault;
        },
      },
    });

    describe.each([
      { code: 'FILE_NOT_FOUND', fault: fileNotFound('/repo/d') },
      { code: 'NOT_A_DIRECTORY', fault: notADirectory('/repo/d') },
      { code: 'PERMISSION_DENIED', fault: permissionDenied('/repo/d') },
    ])('When mv renames it and the listing refuses with $code', ({ fault }) => {
      it('Then each member is asked for by name and moves', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const sut = mv;

        // Act
        const result = await sut(refusingListing(ctx, fault), ['d'], 'e');

        // Assert
        expect(result.moved).toEqual([{ from: 'd/f', to: 'e/f' }]);
      });
    });

    describe('When mv renames it and the listing fails for another reason', () => {
      it('Then that fault is thrown', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(refusingListing(ctx, pathTooLong('/repo/d')), ['d'], 'e'),
          'PATH_TOO_LONG',
        );

        // Assert
        expect(error.data).toMatchObject({ path: '/repo/d' });
      });
    });
  });
});

describe('mv — the destination of a move', () => {
  describe('Given a file and a destination naming it with a final slash', () => {
    describe('When mv renames a directory onto it', () => {
      it('Then it throws MV_DESTINATION_EXISTS naming the file without the slash', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a', 'd/f': 'f' });
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d'], 'a/'), 'MV_DESTINATION_EXISTS');

        // Assert
        expect(error.data).toMatchObject({ source: 'd', destination: 'a' });
        expect(await stagesOfIndex(ctx)).toEqual(['a@0', 'd/f@0']);
      });
    });
  });

  describe('Given an absent source and an absent destination with a final slash', () => {
    describe('When mv', () => {
      it('Then it throws MV_BAD_SOURCE naming the destination as written', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a' });
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['nosuch'], 'fresh/'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toMatchObject({ source: 'nosuch', destination: 'fresh/' });
      });
    });
  });

  describe('Given two sources and an absent destination with a final slash', () => {
    describe('When mv', () => {
      it('Then it throws MV_DESTINATION_NOT_DIRECTORY naming the destination as written', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a', 'd/f': 'f' });
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['d', 'a'], 'fresh/'),
          'MV_DESTINATION_NOT_DIRECTORY',
        );

        // Assert
        expect(error.data).toMatchObject({ destination: 'fresh/' });
      });
    });
  });

  describe('Given a merged tracked destination absent from the work tree', () => {
    describe('When mv renames a file onto it', () => {
      it('Then it moves without force', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a', c: 'c' });
        await ctx.fs.rm(work(ctx, 'c'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a'], 'c');

        // Assert
        expect(result.moved).toEqual([{ from: 'a', to: 'c' }]);
        expect(await readWork(ctx, 'c')).toBe('a');
        expect(await stagesOfIndex(ctx)).toEqual(['c@0']);
      });
    });
  });

  describe('Given unmerged entries beneath a target absent from the work tree', () => {
    describe('When mv renames a file onto it', () => {
      it('Then they stay and the merged entries beneath it leave', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a', 'T/m': 'm', 'T/u': 'u' });
        await leaveUnmerged(ctx, 'T/u');
        await ctx.fs.rmRecursive(work(ctx, 'T'));
        const sut = mv;

        // Act
        await sut(ctx, ['a'], 'T');

        // Assert
        expect(await stagesOfIndex(ctx)).toEqual(['T@0', 'T/u@1', 'T/u@2', 'T/u@3']);
      });
    });
  });

  describe('Given a tracked link to a directory and an absent destination with a final slash', () => {
    describe('When mv renames the link', () => {
      it('Then the link takes the new name', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/f': 'f' });
        await ctx.fs.symlink('d', work(ctx, 'link'));
        await add(ctx, ['link']);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['link'], 'fresh/');

        // Assert
        expect(result.moved).toEqual([{ from: 'link', to: 'fresh' }]);
        expect(await stagesOfIndex(ctx)).toEqual(['d/f@0', 'fresh@0']);
      });
    });
  });

  describe('Given a file and a destination that is its own name with a final slash', () => {
    describe('When mv', () => {
      it('Then it throws MV_INTO_SELF naming the slash form', async () => {
        // Arrange
        const ctx = await seedAndStage({ a: 'a' });
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['a'], 'a/'), 'MV_INTO_SELF');

        // Assert
        expect(error.data).toMatchObject({ source: 'a', destination: 'a/' });
      });
    });
  });
});

describe('mv — a submodule as a source', () => {
  describe('Given a submodule named alone', () => {
    describe('When mv with dryRun', () => {
      it('Then its move is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['sub'], 'sub2', { dryRun: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'sub', to: 'sub2' }], skipped: [] });
      });
    });
  });

  describe('Given a submodule and a target present on disk', () => {
    describe('When mv with force', () => {
      it('Then it throws MV_DESTINATION_EXISTS', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'k', { force: true, dryRun: true }),
          'MV_DESTINATION_EXISTS',
        );

        // Assert
        expect(error.data).toEqual({
          code: 'MV_DESTINATION_EXISTS',
          source: 'sub',
          destination: 'k',
        });
      });
    });
  });

  describe('Given a submodule and its case variant on disk under core.ignorecase', () => {
    describe('When mv', () => {
      it('Then it throws MV_DESTINATION_EXISTS', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await updateConfigEntries(ctx, [{ section: 'core', key: 'ignorecase', value: 'true' }]);
        await ctx.fs.writeUtf8(work(ctx, 'SUB'), 'taken\n');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'SUB', { dryRun: true }),
          'MV_DESTINATION_EXISTS',
        );

        // Assert
        expect(error.data).toEqual({
          code: 'MV_DESTINATION_EXISTS',
          source: 'sub',
          destination: 'SUB',
        });
      });
    });
  });

  describe('Given a submodule and a target whose parent is missing', () => {
    describe('When mv with dryRun', () => {
      it('Then its move is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['sub'], 'zz/y', { dryRun: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'sub', to: 'zz/y' }], skipped: [] });
      });
    });
  });

  describe('Given a submodule and a target beyond a link', () => {
    describe('When mv with dryRun', () => {
      it('Then its move is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.mkdir(work(ctx, 'real'));
        await ctx.fs.symlink('real', work(ctx, 'lk'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['sub'], 'lk/sub', { dryRun: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'sub', to: 'lk/sub' }], skipped: [] });
      });
    });
  });

  describe('Given a directory holding only a submodule and a target beyond a link', () => {
    describe('When mv with dryRun', () => {
      it('Then its move is answered', async () => {
        // Arrange
        const { ctx } = await withSubmodule('p/sub');
        await ctx.fs.mkdir(work(ctx, 'real'));
        await ctx.fs.symlink('real', work(ctx, 'lk'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['p'], 'lk/p', { dryRun: true });

        // Assert
        expect(result).toEqual({ moved: [{ from: 'p/sub', to: 'lk/p/sub' }], skipped: [] });
      });
    });
  });

  describe('Given a directory holding a submodule and a file, and a target beyond a link', () => {
    describe('When mv with skipErrors and dryRun', () => {
      it('Then the file alone is skipped', async () => {
        // Arrange
        const { ctx } = await withSubmodule('p/sub');
        await ctx.fs.writeUtf8(work(ctx, 'p/f'), 'f\n');
        await add(ctx, ['p/f']);
        await ctx.fs.mkdir(work(ctx, 'real'));
        await ctx.fs.symlink('real', work(ctx, 'lk'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['p'], 'lk/p', { skipErrors: true, dryRun: true });

        // Assert
        expect(result).toEqual({
          moved: [{ from: 'p/sub', to: 'lk/p/sub' }],
          skipped: [{ source: 'p/f', reason: 'destination-beyond-symlink' }],
        });
      });
    });
  });

  describe('Given two submodules named alone whose moves would take one target', () => {
    describe('When mv with dryRun', () => {
      it('Then both moves are answered', async () => {
        // Arrange
        const ctx = await withGitlinks(['a/s', 'b/s']);
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['a/s', 'b/s'], 'e', { dryRun: true });

        // Assert
        expect(result).toEqual({
          moved: [
            { from: 'a/s', to: 'e/s' },
            { from: 'b/s', to: 'e/s' },
          ],
          skipped: [],
        });
      });
    });
  });

  describe('Given two directories with a submodule of one name for one target', () => {
    describe('When mv with dryRun', () => {
      it('Then both moves are answered', async () => {
        // Arrange
        const ctx = await withGitlinks(['x/d/s', 'y/d/s']);
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['x/d', 'y/d'], 'e', { dryRun: true });

        // Assert
        expect(result).toEqual({
          moved: [
            { from: 'x/d/s', to: 'e/d/s' },
            { from: 'y/d/s', to: 'e/d/s' },
          ],
          skipped: [],
        });
      });
    });
  });

  describe('Given a directory with a file and a later one with a submodule of that name', () => {
    describe('When mv takes both to one target with dryRun', () => {
      it('Then both moves are answered', async () => {
        // Arrange
        const ctx = await withGitlinks(['y/d/s']);
        await ctx.fs.writeUtf8(work(ctx, 'x/d/s'), 's\n');
        await add(ctx, ['x/d/s']);
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['x/d', 'y/d'], 'e', { dryRun: true });

        // Assert
        expect(result).toEqual({
          moved: [
            { from: 'x/d/s', to: 'e/d/s' },
            { from: 'y/d/s', to: 'e/d/s' },
          ],
          skipped: [],
        });
      });
    });
  });

  describe('Given a directory with a submodule and a later one with a file of that name', () => {
    describe('When mv takes both to one target with dryRun', () => {
      it('Then both moves are answered', async () => {
        // Arrange
        const ctx = await withGitlinks(['x/d/s']);
        await ctx.fs.writeUtf8(work(ctx, 'y/d/s'), 's\n');
        await add(ctx, ['y/d/s']);
        await ctx.fs.mkdir(work(ctx, 'e'));
        const sut = mv;

        // Act
        const result = await sut(ctx, ['x/d', 'y/d'], 'e', { dryRun: true });

        // Assert
        expect(result).toEqual({
          moved: [
            { from: 'x/d/s', to: 'e/d/s' },
            { from: 'y/d/s', to: 'e/d/s' },
          ],
          skipped: [],
        });
      });
    });
  });
});

/** A populated submodule whose `.gitmodules` was edited after it was staged. */
const withEditedGitmodules = async (path = 'sub'): Promise<SubmoduleFixture> => {
  const fixture = await withSubmodule(path);
  const staged = `[submodule "${path}"]\n\tpath = ${path}\n\turl = ../up\n`;
  await fixture.ctx.fs.writeUtf8(work(fixture.ctx, '.gitmodules'), staged);
  await add(fixture.ctx, ['.gitmodules']);
  await fixture.ctx.fs.writeUtf8(work(fixture.ctx, '.gitmodules'), `${staged}# edited\n`);
  return fixture;
};

/** A populated submodule whose `.git` file names nothing. */
const withBrokenGitfile = async (path = 'sub'): Promise<SubmoduleFixture> => {
  const fixture = await withSubmodule(path);
  await fixture.ctx.fs.writeUtf8(work(fixture.ctx, `${path}/.git`), 'gitdir: nowhere\n');
  return fixture;
};

/** `ctx` over a disk that throws when a `.gitmodules` or a `.git` below the root is asked for. */
const refusingSubmoduleFiles = (ctx: Context): Context => {
  const refused = (path: unknown): boolean =>
    typeof path === 'string' &&
    (path.endsWith('/.gitmodules') ||
      (path.endsWith('/.git') && path !== `${ctx.layout.workDir}/.git`));
  const fs = new Proxy(ctx.fs, {
    get: (target, property) => {
      const member: unknown = Reflect.get(target, property);
      if (typeof member !== 'function') return member;
      return (...args: ReadonlyArray<unknown>): unknown => {
        if (refused(args[0])) throw new Error(`asked for ${String(args[0])}`);
        return Reflect.apply(member, target, args);
      };
    },
  });
  return { ...ctx, fs };
};

describe('mv — the refusals of a submodule', () => {
  describe('Given an unmerged gitlink with its directory on disk', () => {
    describe('When mv names it', () => {
      it('Then it throws MV_SOURCE_CONFLICTED naming the pair', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await unmergeEntry(ctx, 'sub');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['sub'], 'sub2'), 'MV_SOURCE_CONFLICTED');

        // Assert
        expect(error.data).toEqual({
          code: 'MV_SOURCE_CONFLICTED',
          source: 'sub',
          destination: 'sub2',
        });
        expect(await exists(ctx, 'sub')).toBe(true);
      });
    });

    describe('When mv names it with skipErrors', () => {
      it('Then it is skipped as conflicted', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await unmergeEntry(ctx, 'sub');
        const sut = mv;

        // Act
        const result = await sut(ctx, ['sub'], 'sub2', { skipErrors: true });

        // Assert
        expect(result).toEqual({ moved: [], skipped: [{ source: 'sub', reason: 'conflicted' }] });
        expect(await exists(ctx, 'sub')).toBe(true);
      });
    });
  });

  describe('Given an unmerged path whose first stage is a file and whose others are gitlinks', () => {
    describe('When mv names it', () => {
      it('Then it throws MV_SOURCE_CONFLICTED', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await unmergeEntry(ctx, 'sub', { 1: FILE_MODE.REGULAR });
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['sub'], 'sub2'), 'MV_SOURCE_CONFLICTED');

        // Assert
        expect(error.data).toEqual({
          code: 'MV_SOURCE_CONFLICTED',
          source: 'sub',
          destination: 'sub2',
        });
      });
    });
  });

  describe('Given an unmerged file with a directory in its place, beside a gitlink', () => {
    describe('When mv names the file', () => {
      it('Then it throws MV_BAD_SOURCE', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await unmergeEntry(ctx, 'k');
        await ctx.fs.rm(work(ctx, 'k'));
        await ctx.fs.mkdir(work(ctx, 'k'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['k'], 'k2'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toEqual({ code: 'MV_BAD_SOURCE', source: 'k', destination: 'k2' });
      });
    });
  });

  describe('Given an unmerged gitlink inside a directory, beside a file', () => {
    describe('When mv names the directory', () => {
      it('Then it throws MV_SOURCE_CONFLICTED naming the gitlink', async () => {
        // Arrange
        const { ctx } = await withSubmodule('p/sub');
        await unmergeEntry(ctx, 'p/sub');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['p'], 'q'), 'MV_SOURCE_CONFLICTED');

        // Assert
        expect(error.data).toEqual({
          code: 'MV_SOURCE_CONFLICTED',
          source: 'p/sub',
          destination: 'q/sub',
        });
      });
    });

    describe('When mv names the directory with skipErrors', () => {
      it('Then the gitlink stays in the index and the file moves', async () => {
        // Arrange
        const { ctx } = await withSubmodule('p/sub');
        await ctx.fs.writeUtf8(work(ctx, 'p/f'), 'f\n');
        await add(ctx, ['p/f']);
        await unmergeEntry(ctx, 'p/sub');
        const sut = mv;

        // Act
        const result = await sut(ctx, ['p'], 'q', { skipErrors: true });

        // Assert
        expect(result).toEqual({
          moved: [{ from: 'p/f', to: 'q/f' }],
          skipped: [{ source: 'p/sub', reason: 'conflicted' }],
        });
        expect(await stagesOfIndex(ctx)).toEqual(['k@0', 'p/sub@1', 'p/sub@2', 'p/sub@3', 'q/f@0']);
      });
    });

    describe('When mv moves the directory one level down with skipErrors', () => {
      it("Then the submodule's .git file keeps what it held", async () => {
        // Arrange
        const { ctx } = await withSubmodule('p/sub');
        await ctx.fs.mkdir(work(ctx, 'keep'));
        await unmergeEntry(ctx, 'p/sub');
        const before = await readWork(ctx, 'p/sub/.git');
        const sut = mv;

        // Act
        await sut(ctx, ['p'], 'keep', { skipErrors: true });

        // Assert
        expect(await readWork(ctx, 'keep/p/sub/.git')).toBe(before);
      });
    });
  });

  describe('Given .gitmodules edited after it was staged', () => {
    describe('When mv renames the submodule', () => {
      it('Then it throws GITMODULES_NOT_STAGED and nothing moves', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'sub2', {}),
          'GITMODULES_NOT_STAGED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
        expect(await exists(ctx, 'sub')).toBe(true);
        expect(await exists(ctx, 'sub2')).toBe(false);
      });
    });

    describe('When mv renames it with skipErrors', () => {
      it('Then it throws GITMODULES_NOT_STAGED and nothing moves', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'sub2', { skipErrors: true }),
          'GITMODULES_NOT_STAGED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
        expect(await exists(ctx, 'sub')).toBe(true);
        expect(await exists(ctx, 'sub2')).toBe(false);
      });
    });

    describe('When mv renames it with force', () => {
      it('Then it throws GITMODULES_NOT_STAGED and nothing moves', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'sub2', { force: true }),
          'GITMODULES_NOT_STAGED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
        expect(await exists(ctx, 'sub')).toBe(true);
        expect(await exists(ctx, 'sub2')).toBe(false);
      });
    });

    describe('When mv renames it with dryRun', () => {
      it('Then it throws GITMODULES_NOT_STAGED and nothing moves', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'sub2', { dryRun: true }),
          'GITMODULES_NOT_STAGED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
        expect(await exists(ctx, 'sub')).toBe(true);
        expect(await exists(ctx, 'sub2')).toBe(false);
      });
    });
  });

  describe('Given .gitmodules edited and a submodule inside a directory', () => {
    describe('When mv renames the directory', () => {
      it('Then it throws GITMODULES_NOT_STAGED and nothing moves', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules('p/sub');
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['p'], 'q'), 'GITMODULES_NOT_STAGED');

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
        expect(await exists(ctx, 'p/sub')).toBe(true);
        expect(await exists(ctx, 'q')).toBe(false);
      });
    });
  });

  describe('Given .gitmodules edited and a target that exists', () => {
    describe('When mv names the submodule', () => {
      it('Then it throws MV_DESTINATION_EXISTS', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['sub'], 'k'), 'MV_DESTINATION_EXISTS');

        // Assert
        expect(error.data).toEqual({
          code: 'MV_DESTINATION_EXISTS',
          source: 'sub',
          destination: 'k',
        });
      });
    });
  });

  describe('Given .gitmodules edited and a target whose parent is missing', () => {
    describe('When mv names the submodule', () => {
      it('Then it throws GITMODULES_NOT_STAGED', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['sub'], 'zz/y'), 'GITMODULES_NOT_STAGED');

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
      });
    });
  });

  describe('Given .gitmodules edited and an absent source after the submodule', () => {
    describe('When mv names both', () => {
      it('Then it throws GITMODULES_NOT_STAGED', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        await ctx.fs.mkdir(work(ctx, 'keep'));
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub', 'nosuch'], 'keep'),
          'GITMODULES_NOT_STAGED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
      });
    });
  });

  describe('Given .gitmodules edited and an absent source beside the submodule', () => {
    describe('When mv names both with skipErrors', () => {
      it('Then it still throws GITMODULES_NOT_STAGED', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        await ctx.fs.mkdir(work(ctx, 'keep'));
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['nosuch', 'sub'], 'keep', { skipErrors: true }),
          'GITMODULES_NOT_STAGED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
      });
    });
  });

  describe('Given .gitmodules edited and an absent source before the submodule', () => {
    describe('When mv names both', () => {
      it('Then it throws MV_BAD_SOURCE', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules();
        await ctx.fs.mkdir(work(ctx, 'keep'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['nosuch', 'sub'], 'keep'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toEqual({
          code: 'MV_BAD_SOURCE',
          source: 'nosuch',
          destination: 'keep/nosuch',
        });
      });
    });
  });

  describe('Given .gitmodules edited and an absent member after the gitlink', () => {
    describe('When mv names the directory', () => {
      it('Then it throws GITMODULES_NOT_STAGED', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules('p/sub');
        await ctx.fs.writeUtf8(work(ctx, 'p/z'), 'f\n');
        await add(ctx, ['p/z']);
        await ctx.fs.rm(work(ctx, 'p/z'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['p'], 'q'), 'GITMODULES_NOT_STAGED');

        // Assert
        expect(error.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
      });
    });
  });

  describe('Given .gitmodules edited and an absent member before the gitlink', () => {
    describe('When mv names the directory', () => {
      it('Then it throws MV_BAD_SOURCE naming the member', async () => {
        // Arrange
        const { ctx } = await withEditedGitmodules('p/sub');
        await ctx.fs.writeUtf8(work(ctx, 'p/a'), 'f\n');
        await add(ctx, ['p/a']);
        await ctx.fs.rm(work(ctx, 'p/a'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['p'], 'q'), 'MV_BAD_SOURCE');

        // Assert
        expect(error.data).toEqual({ code: 'MV_BAD_SOURCE', source: 'p/a', destination: 'q/a' });
      });
    });
  });

  describe('Given a .git file that names nothing', () => {
    describe('When mv names the submodule with skipErrors', () => {
      it('Then it throws GITFILE_NOT_A_REPOSITORY', async () => {
        // Arrange
        const { ctx } = await withBrokenGitfile();
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'sub2', { skipErrors: true }),
          'GITFILE_NOT_A_REPOSITORY',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe('Given a .git file that names nothing inside a directory', () => {
    describe('When mv names the directory with skipErrors', () => {
      it('Then it throws GITFILE_NOT_A_REPOSITORY', async () => {
        // Arrange
        const { ctx } = await withBrokenGitfile('p/sub');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['p'], 'q', { skipErrors: true }),
          'GITFILE_NOT_A_REPOSITORY',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/sub/.git' });
      });
    });
  });

  describe('Given a .git file that names nothing and an absent later source', () => {
    describe('When mv names both', () => {
      it('Then it throws GITFILE_NOT_A_REPOSITORY', async () => {
        // Arrange
        const { ctx } = await withBrokenGitfile();
        await ctx.fs.mkdir(work(ctx, 'keep'));
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub', 'nosuch'], 'keep'),
          'GITFILE_NOT_A_REPOSITORY',
        );

        // Assert
        expect(error.data).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
      });
    });
  });

  describe('Given a .git file that names nothing and an absent later member', () => {
    describe('When mv names the directory', () => {
      it('Then it throws GITFILE_NOT_A_REPOSITORY', async () => {
        // Arrange
        const { ctx } = await withBrokenGitfile('p/sub');
        await ctx.fs.writeUtf8(work(ctx, 'p/z'), 'z\n');
        await add(ctx, ['p/z']);
        await ctx.fs.rm(work(ctx, 'p/z'));
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['p'], 'q'), 'GITFILE_NOT_A_REPOSITORY');

        // Assert
        expect(error.data).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/sub/.git' });
      });
    });
  });

  describe('Given an edited .gitmodules and a disk that throws when a submodule file is asked for', () => {
    describe('When mv renames a file', () => {
      it('Then it moves', async () => {
        // Arrange
        const fixture = await withEditedGitmodules();
        await fixture.ctx.fs.writeUtf8(work(fixture.ctx, 'd/f'), 'f\n');
        await add(fixture.ctx, ['d/f']);
        const ctx = refusingSubmoduleFiles(fixture.ctx);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['k'], 'k2');

        // Assert
        expect(result).toEqual({ moved: [{ from: 'k', to: 'k2' }], skipped: [] });
      });
    });

    describe('When mv renames a directory without a submodule', () => {
      it('Then it moves', async () => {
        // Arrange
        const fixture = await withEditedGitmodules();
        await fixture.ctx.fs.writeUtf8(work(fixture.ctx, 'd/f'), 'f\n');
        await add(fixture.ctx, ['d/f']);
        const ctx = refusingSubmoduleFiles(fixture.ctx);
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e');

        // Assert
        expect(result).toEqual({ moved: [{ from: 'd/f', to: 'e/f' }], skipped: [] });
      });
    });
  });
});

const gitmodulesNaming = (path: string): string =>
  `[submodule "sub"]\n\tpath = ${path}\n\turl = ../up\n`;

/** A populated submodule whose `.gitmodules` row is staged, `extra` after it. */
const withStagedRow = async (extra = ''): Promise<SubmoduleFixture> => {
  const fixture = await withSubmodule();
  await fixture.ctx.fs.writeUtf8(
    work(fixture.ctx, '.gitmodules'),
    `${gitmodulesNaming('sub')}${extra}`,
  );
  await add(fixture.ctx, ['.gitmodules']);
  return fixture;
};

const indexIds = async (ctx: Context): Promise<ReadonlyArray<readonly [string, string]>> =>
  (await readIndex(ctx)).entries.map((entry) => [entry.path, entry.id] as const);

describe('mv — the .gitmodules of a moved submodule', () => {
  describe('Given a submodule named alone with its row staged', () => {
    describe('When mv', () => {
      it('Then the new text is staged and the index holds the new path', async () => {
        // Arrange
        const { ctx } = await withStagedRow();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['sub'], 'sub2');

        // Assert
        const staged = await indexEntry(ctx, '.gitmodules');
        const expected = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode(gitmodulesNaming('sub2')),
        });
        expect(result).toEqual({ moved: [{ from: 'sub', to: 'sub2' }], skipped: [] });
        expect(await readWork(ctx, '.gitmodules')).toBe(gitmodulesNaming('sub2'));
        expect(staged?.id).toBe(expected);
        expect((await indexIds(ctx)).map(([path]) => path)).toEqual(['.gitmodules', 'k', 'sub2']);
      });
    });
  });

  describe('Given the lock of .gitmodules held', () => {
    describe('When mv names the submodule', () => {
      it('Then the submodule moves with both pointers and .gitmodules keeps its entry', async () => {
        // Arrange
        const { ctx } = await withStagedRow();
        await updateConfigEntries(ctx, [{ section: 'core', key: 'configLockTimeout', value: '0' }]);
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules.lock'), '');
        const before = await indexEntry(ctx, '.gitmodules');
        const sut = mv;

        // Act
        await sut(ctx, ['sub'], 'sub2');

        // Assert
        expect(await indexEntry(ctx, '.gitmodules')).toEqual(before);
        expect(await indexEntry(ctx, 'sub2')).toBeDefined();
        expect(await readWork(ctx, 'sub2/.git')).toBe('gitdir: ../.git/modules/sub\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`)).toContain(
          'worktree = ../../../sub2',
        );
      });
    });
  });

  describe('Given a rename that is refused', () => {
    describe('When mv names the submodule with skipErrors', () => {
      it('Then .gitmodules is left as it stands', async () => {
        // Arrange
        const { ctx } = await withStagedRow();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['sub'], 'zz/y', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'sub', reason: 'rename-failed' }]);
        expect(await readWork(ctx, '.gitmodules')).toBe(gitmodulesNaming('sub'));
      });
    });
  });

  describe('Given a bad update mode in another row', () => {
    describe('When mv names the submodule with skipErrors', () => {
      it('Then it throws, the directory stays renamed and the index is unchanged', async () => {
        // Arrange
        const { ctx } = await withStagedRow(
          '[submodule "x"]\n\tpath = x\n\turl = ../up\n\tupdate = bogus\n',
        );
        const before = await indexIds(ctx);
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['sub'], 'sub2', { skipErrors: true }),
          'INVALID_OPTION',
        );

        // Assert
        expect(error.data).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.x.update',
          reason: "invalid value 'bogus'",
        });
        expect(await exists(ctx, 'sub')).toBe(false);
        expect(await exists(ctx, 'sub2/u')).toBe(true);
        expect(await indexIds(ctx)).toEqual(before);
      });
    });
  });
});

const rowOf = (name: string, path: string): string =>
  `[submodule "${name}"]\n\tpath = ${path}\n\turl = ../up\n`;

/** `d/s1` and `d/s2`, two populated submodules, `.gitmodules` staged with a row for each. */
const withTwoInADirectory = async (): Promise<Context> => {
  const { ctx } = await withSubmodule('d/s1', 's1');
  await populateSubmodule(ctx, 'd/s2', 's2');
  await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), `${rowOf('s1', 'd/s1')}${rowOf('s2', 'd/s2')}`);
  await add(ctx, ['d/s2', '.gitmodules']);
  return ctx;
};

const moduleConfigOf = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/${name}/config`);

describe('mv — the submodules inside a moved directory', () => {
  describe('Given a directory holding two submodules', () => {
    describe('When mv renames it', () => {
      it('Then both rows, .git files and core.worktree name the new place', async () => {
        // Arrange
        const ctx = await withTwoInADirectory();
        const sut = mv;

        // Act
        await sut(ctx, ['d'], 'e');

        // Assert
        const rows = `${rowOf('s1', 'e/s1')}${rowOf('s2', 'e/s2')}`;
        const staged = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode(rows),
        });
        expect(await readWork(ctx, '.gitmodules')).toBe(rows);
        expect((await indexEntry(ctx, '.gitmodules'))?.id).toBe(staged);
        expect(await readWork(ctx, 'e/s1/.git')).toBe('gitdir: ../../.git/modules/s1\n');
        expect(await readWork(ctx, 'e/s2/.git')).toBe('gitdir: ../../.git/modules/s2\n');
        expect(await moduleConfigOf(ctx, 's1')).toContain('worktree = ../../../e/s1');
        expect(await moduleConfigOf(ctx, 's2')).toContain('worktree = ../../../e/s2');
      });
    });
  });

  describe('Given a locked module config on a member and a second named submodule', () => {
    describe('When mv moves the directory, then the submodule', () => {
      it('Then the second is whole and the index is unchanged', async () => {
        // Arrange
        const ctx = await withTwoInADirectory();
        await populateSubmodule(ctx, 'sub', 'sub');
        await add(ctx, ['sub']);
        await ctx.fs.mkdir(work(ctx, 'keep'));
        await updateConfigEntries(ctx, [{ section: 'core', key: 'configLockTimeout', value: '0' }]);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/modules/s1/config.lock`, '');
        const before = await indexIds(ctx);
        const sut = mv;

        // Act
        const error = await expectError(() => sut(ctx, ['d', 'sub'], 'keep'), 'RESOURCE_LOCKED');

        // Assert
        expect(error.data).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${ctx.layout.gitDir}/modules/s1/config.lock`,
        });
        expect(await readWork(ctx, 'keep/sub/.git')).toBe('gitdir: ../../.git/modules/sub\n');
        expect(await moduleConfigOf(ctx, 'sub')).toContain('worktree = ../../../keep/sub');
        expect(await indexIds(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a directory whose rename is refused', () => {
    describe('When mv with skipErrors', () => {
      it("Then each submodule's .git file stands at its new place and the directory is gone", async () => {
        // Arrange
        const ctx = await withTwoInADirectory();
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'zz/y', { skipErrors: true });

        // Assert
        expect(result.skipped).toEqual([{ source: 'd', reason: 'rename-failed' }]);
        expect(await readWork(ctx, 'zz/y/s1/.git')).toBe('gitdir: ../../../.git/modules/s1\n');
        expect(await readWork(ctx, 'zz/y/s2/.git')).toBe('gitdir: ../../../.git/modules/s2\n');
        expect(await exists(ctx, 'd')).toBe(false);
      });
    });
  });

  describe('Given a directory whose rename is refused and a new place that may not be made', () => {
    describe('When mv with skipErrors', () => {
      it('Then it throws PERMISSION_DENIED and the source directory is still there', async () => {
        // Arrange
        const ctx = await withTwoInADirectory();
        const refusing: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            mkdir: async (path: string) => {
              if (path === work(ctx, 'zz/y/s1')) throw permissionDenied(path);
              await ctx.fs.mkdir(path);
            },
          },
        };
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(refusing, ['d'], 'zz/y', { skipErrors: true }),
          'PERMISSION_DENIED',
        );

        // Assert
        expect(error.data).toEqual({ code: 'PERMISSION_DENIED', path: work(ctx, 'zz/y/s1') });
        expect(await exists(ctx, 'd/s1/u')).toBe(true);
        expect(await exists(ctx, 'd/s2/u')).toBe(true);
      });
    });
  });

  describe('Given a file on the way to the new place of a directory', () => {
    describe('When mv with skipErrors', () => {
      it('Then it throws NOT_A_DIRECTORY naming the first submodule and the directory stays', async () => {
        // Arrange
        const ctx = await withTwoInADirectory();
        await ctx.fs.writeUtf8(work(ctx, 'b'), 'b\n');
        const before = await indexIds(ctx);
        const config = await moduleConfigOf(ctx, 's1');
        const sut = mv;

        // Act
        const error = await expectError(
          () => sut(ctx, ['d'], 'b/c', { skipErrors: true }),
          'NOT_A_DIRECTORY',
        );

        // Assert
        expect(error.data).toEqual({ code: 'NOT_A_DIRECTORY', path: work(ctx, 'b/c/s1') });
        expect(await readWork(ctx, 'b')).toBe('b\n');
        expect(await readWork(ctx, '.gitmodules')).toBe(
          `${rowOf('s1', 'b/c/s1')}${rowOf('s2', 'd/s2')}`,
        );
        expect(await readWork(ctx, 'd/s1/.git')).toBe('gitdir: ../../.git/modules/s1\n');
        expect(await moduleConfigOf(ctx, 's1')).toBe(config);
        expect(await exists(ctx, 'd/s2/u')).toBe(true);
        expect(await indexIds(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a directory holding a skip-worktree submodule that is absent', () => {
    describe('When mv renames it', () => {
      it('Then that gitlink moves in the index and is not followed', async () => {
        // Arrange
        const ctx = await withTwoInADirectory();
        await markSkipWorktree(ctx, 'd/s2');
        await ctx.fs.rmRecursive(work(ctx, 'd/s2'));
        const config = await moduleConfigOf(ctx, 's2');
        const sut = mv;

        // Act
        const result = await sut(ctx, ['d'], 'e');

        // Assert
        expect(result.moved).toEqual([
          { from: 'd/s1', to: 'e/s1' },
          { from: 'd/s2', to: 'e/s2' },
        ]);
        expect(await readWork(ctx, '.gitmodules')).toBe(
          `${rowOf('s1', 'e/s1')}${rowOf('s2', 'd/s2')}`,
        );
        expect(await exists(ctx, 'e/s2')).toBe(false);
        expect(await moduleConfigOf(ctx, 's2')).toBe(config);
      });
    });
  });
});
