import { describe, expect, it, vi } from 'vitest';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import {
  materializeTree,
  materializeTreeJudging,
} from '../../../../src/application/primitives/materialize-tree.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { GitIndex, IndexEntry } from '../../../../src/domain/git-index/index.js';
import { STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import { FILE_MODE, type FileMode } from '../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId, TreeEntry } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import { scriptedCommandRunner } from '../../../fixtures/scripted-command-runner.js';
import { withExecutableWorkFile } from '../../support/executable-work-file.js';
import { recordingProgress } from '../commands/fixtures.js';
import { buildSeededContext, recordedStatOf } from './fixtures.js';

const EMPTY_INDEX: GitIndex = {
  version: 2,
  entries: [],
  extensions: [],
  trailerSha: new Uint8Array(0),
};

const writeBlob = async (
  ctx: Awaited<ReturnType<typeof buildSeededContext>>,
  content: string,
): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  });

const makeIndexEntry = (path: string, id: ObjectId, stage: 0 | 1 | 2 | 3 = 0): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: { ...STAGE0_FLAGS, stage },
  path: path as FilePath,
});

/** Build a one-level-nested tree (`<dir>/<name>` blobs) and return its id. */
const writeNestedTree = async (
  ctx: Awaited<ReturnType<typeof buildSeededContext>>,
  files: ReadonlyArray<{ readonly dir: string; readonly name: string; readonly id: ObjectId }>,
): Promise<ObjectId> => {
  const byDir = new Map<string, TreeEntry[]>();
  for (const f of files) {
    const list = byDir.get(f.dir) ?? [];
    list.push(treeEntry(FILE_MODE.REGULAR, f.name as FilePath, f.id));
    byDir.set(f.dir, list);
  }
  const rootEntries: TreeEntry[] = [];
  for (const [dir, entries] of byDir) {
    const subId = await writeTree(ctx, entries);
    rootEntries.push(treeEntry(FILE_MODE.DIRECTORY, dir as FilePath, subId));
  }
  return writeTree(ctx, rootEntries);
};

type TestContext = Awaited<ReturnType<typeof buildSeededContext>>;

const refusalOf = async (run: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof TsgitError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
};

const indexOf = async (
  _ctx: TestContext,
  entries: ReadonlyArray<IndexEntry>,
): Promise<GitIndex> => ({ ...EMPTY_INDEX, entries });

/** An entry whose stat fields are the work file's own, so only the content can differ. */
const flaggedEntry = async (
  ctx: TestContext,
  path: string,
  id: ObjectId,
  flags: Partial<IndexEntry['flags']>,
): Promise<IndexEntry> => {
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${path}`);
  return {
    ...makeIndexEntry(path, id),
    ...recordedStatOf(stat),
    flags: { ...STAGE0_FLAGS, ...flags },
  };
};

describe('materializeTree', () => {
  describe('Given a tree holding �.txt and 😀.txt', () => {
    describe('When materializeTree runs', () => {
      it('Then the entries come back �.txt first', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'x');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '�.txt' as FilePath, blobId),
          treeEntry(FILE_MODE.REGULAR, '\u{1F600}.txt' as FilePath, blobId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['�.txt', '\u{1F600}.txt']);
      });
    });
  });

  describe('Given an empty index and a target tree with one blob', () => {
    describe('When materializeTree runs', () => {
      it('Then writes the blob to the workdir', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'hello');
        const treeEntries: TreeEntry[] = [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ];
        const treeId = await writeTree(ctx, treeEntries);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
        });

        // Assert
        expect(result.written).toBe(1);
        expect(result.deleted).toBe(0);
        expect(result.newIndexEntries).toHaveLength(1);
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/a.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('hello');
      });
    });
  });

  describe('Given an index with one path and an empty target tree (with force)', () => {
    describe('When materializeTree runs', () => {
      it('Then deletes the file', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'soon-gone');
        await ctx.fs.write(`${ctx.layout.workDir}/old.txt`, new TextEncoder().encode('soon-gone'));
        const treeId = await writeTree(ctx, []);
        const index: GitIndex = { ...EMPTY_INDEX, entries: [makeIndexEntry('old.txt', blobId)] };

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
        });

        // Assert
        expect(result.deleted).toBe(1);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/old.txt`)).toBe(false);
      });
    });
  });

  describe('Given an up-to-date noop entry AND forceRewriteAll', () => {
    describe('When materializeTree runs', () => {
      it('Then nothing is written and the donor entry is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const absPath = `${ctx.layout.workDir}/a.txt`;
        await ctx.fs.write(absPath, new TextEncoder().encode('committed'));
        const donor = indexEntryFromStat(
          await ctx.fs.lstat(absPath),
          FILE_MODE.REGULAR,
          blobId,
          'a.txt' as FilePath,
        );
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [donor],
          indexMtime: { seconds: 4_000_000_000, nanoseconds: 0 },
        };

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.written).toBe(0);
        expect(result.newIndexEntries).toEqual([donor]);
      });
    });
  });

  describe('Given a stale noop entry (index matches target) AND forceRewriteAll', () => {
    describe('When materializeTree runs', () => {
      it('Then the stale path is rewritten', async () => {
        // Arrange — seed index with the same id+mode the target tree has. The
        // index→target diff would normally classify this as `noop` and skip the
        // write. With `forceRewriteAll: true`, a path whose stat is not up to date
        // (the entry's zero stat never matches the file) must be rewritten — the
        // hard-reset use case where the working tree may have diverged.
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const indexWithMatch: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('a.txt', blobId)],
        };
        // Simulate a locally-modified file: index says 'committed', disk says 'dirty'.
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('dirty'));

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: indexWithMatch,
          force: true,
          forceRewriteAll: true,
        });

        // Assert — `written` includes the upgraded noop, and the file content
        // reverts to the committed blob.
        expect(result.written).toBe(1);
        const onDisk = new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`));
        expect(onDisk).toBe('committed');
      });
    });
  });

  describe('Given an assume-unchanged entry matching the target whose file was edited AND forceRewriteAll', () => {
    describe('When materializeTree runs', () => {
      it('Then the rewritten entry keeps assumeValid', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const assumed = makeIndexEntry('a.txt', blobId);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [{ ...assumed, flags: { ...assumed.flags, assumeValid: true } }],
        };
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('edited'));

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.written).toBe(1);
        expect(result.newIndexEntries.map((e) => e.flags.assumeValid)).toEqual([true]);
      });
    });
  });

  describe('Given a flagged entry whose id differs from the target AND forceRewriteAll', () => {
    describe('When the entry is stat-clean', () => {
      it('Then the assumeValid entry is rewritten with its flag cleared', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldId = await writeBlob(ctx, 'old');
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('old'));
        const index = await indexOf(ctx, [
          await flaggedEntry(ctx, 'a.txt', oldId, { assumeValid: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.assumeValid)).toEqual([false]);
        expect(new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`))).toBe(
          'committed',
        );
      });

      it('Then the skipWorktree entry is rewritten and keeps its bit', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldId = await writeBlob(ctx, 'old');
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('old'));
        const index = await indexOf(ctx, [
          await flaggedEntry(ctx, 'a.txt', oldId, { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([true]);
        expect(new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`))).toBe(
          'committed',
        );
      });
    });

    describe('When the file is not up to date', () => {
      it('Then it refuses naming the path and keeps the work file', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldId = await writeBlob(ctx, 'old');
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const assumed = makeIndexEntry('a.txt', oldId);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [{ ...assumed, flags: { ...assumed.flags, assumeValid: true } }],
        };
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('old'));
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, {
            targetTree: treeId,
            currentIndex: index,
            force: true,
            forceRewriteAll: true,
          }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect(new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`))).toBe(
          'old',
        );
      });
    });
  });

  describe('Given an assume-unchanged entry whose mode differs from the target AND forceRewriteAll', () => {
    describe('When the entry is stat-clean', () => {
      it('Then the rewritten entry carries fresh flags', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.EXECUTABLE, 'a.txt' as FilePath, blobId),
        ]);
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('committed'));
        const index = await indexOf(ctx, [
          await flaggedEntry(ctx, 'a.txt', blobId, { assumeValid: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.assumeValid)).toEqual([false]);
      });
    });

    describe('When the file is not up to date', () => {
      it('Then it refuses naming the path', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.EXECUTABLE, 'a.txt' as FilePath, blobId),
        ]);
        const assumed = makeIndexEntry('a.txt', blobId);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [{ ...assumed, flags: { ...assumed.flags, assumeValid: true } }],
        };
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('committed'));
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, {
            targetTree: treeId,
            currentIndex: index,
            force: true,
            forceRewriteAll: true,
          }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
      });
    });
  });

  describe('Given sparse checkout is off and a skip-worktree entry the target changes', () => {
    const skipWorktreeFixture = async (
      workFile: 'present' | 'absent',
    ): Promise<{ ctx: TestContext; index: GitIndex; oldTree: ObjectId; treeId: ObjectId }> => {
      const ctx = await buildSeededContext();
      const oldId = await writeBlob(ctx, 'old');
      const blobId = await writeBlob(ctx, 'committed');
      const oldTree = await writeTree(ctx, [
        treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, oldId),
      ]);
      const treeId = await writeTree(ctx, [
        treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
      ]);
      if (workFile === 'present') {
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('old'));
      }
      const entry =
        workFile === 'present'
          ? await flaggedEntry(ctx, 'a.txt', oldId, { skipWorktree: true })
          : { ...makeIndexEntry('a.txt', oldId), flags: { ...STAGE0_FLAGS, skipWorktree: true } };
      return { ctx, index: await indexOf(ctx, [entry]), oldTree, treeId };
    };

    describe('When a forced one-way materialise writes it', () => {
      it('Then the written entry carries skipWorktree', async () => {
        // Arrange
        const { ctx, index, treeId } = await skipWorktreeFixture('present');
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([true]);
      });
    });

    describe('When a restore scoped to its path writes it', () => {
      it('Then the written entry drops skipWorktree', async () => {
        // Arrange
        const { ctx, index, treeId } = await skipWorktreeFixture('present');
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          paths: new Set(['a.txt' as FilePath]),
          force: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([false]);
      });
    });

    describe('When a two-way switch writes it', () => {
      it('Then the written entry keeps skipWorktree', async () => {
        // Arrange
        const { ctx, index, oldTree, treeId } = await skipWorktreeFixture('present');
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          headTree: oldTree,
          force: false,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([true]);
      });
    });

    describe('When its work file is absent and the target changes it', () => {
      it('Then the entry is written and keeps skipWorktree', async () => {
        // Arrange
        const { ctx, index, treeId } = await skipWorktreeFixture('absent');
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([true]);
      });
    });

    describe('When the target deletes it', () => {
      it('Then no entry is written for the path', async () => {
        // Arrange
        const { ctx, index } = await skipWorktreeFixture('absent');
        const emptyTree = await writeTree(ctx, []);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: emptyTree,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.newIndexEntries).toEqual([]);
      });
    });

    describe('When the entry is also assume-unchanged and lands on the same blob', () => {
      it('Then both flags survive', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('committed'));
        const index = await indexOf(ctx, [
          await flaggedEntry(ctx, 'a.txt', blobId, { assumeValid: true, skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          forceRewriteAll: true,
        });

        // Assert
        expect(
          result.newIndexEntries.map((e) => [e.flags.assumeValid, e.flags.skipWorktree]),
        ).toEqual([[true, true]]);
      });
    });
  });

  describe('Given a sparse matcher and a skip-worktree entry the target changes', () => {
    describe('When the patterns include the path', () => {
      it('Then the written entry is not skip-worktree', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldId = await writeBlob(ctx, 'old');
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          {
            ...makeIndexEntry('a.txt', oldId),
            flags: { ...STAGE0_FLAGS, skipWorktree: true },
          },
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          sparse: () => true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([false]);
      });
    });

    describe('When the patterns exclude the path', () => {
      it('Then the synthesised entry is skip-worktree', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldId = await writeBlob(ctx, 'old');
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          {
            ...makeIndexEntry('a.txt', oldId),
            flags: { ...STAGE0_FLAGS, skipWorktree: true },
          },
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          sparse: () => false,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([true]);
      });
    });
  });

  describe('Given a forced one-way materialise over flagged entries the target replaces', () => {
    const edited = async (
      ctx: TestContext,
      path: string,
      content: string,
      flags: Partial<IndexEntry['flags']>,
    ): Promise<IndexEntry> => {
      const id = await writeBlob(ctx, 'old');
      await ctx.fs.write(`${ctx.layout.workDir}/${path}`, new TextEncoder().encode(content));
      return { ...makeIndexEntry(path, id), flags: { ...STAGE0_FLAGS, ...flags } };
    };
    const FORCED = { force: true, forceRewriteAll: true } as const;

    describe('When the target changes an edited skip-worktree file', () => {
      it('Then it refuses naming the path and the file keeps its edit', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, { targetTree: treeId, currentIndex: index, ...FORCED }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect(new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`))).toBe(
          'edited',
        );
      });
    });

    describe('When the target deletes an edited skip-worktree file', () => {
      it('Then it refuses naming the path and the file stays', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const treeId = await writeTree(ctx, []);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, { targetTree: treeId, currentIndex: index, ...FORCED }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(true);
      });
    });

    describe('When three edited flagged files are replaced', () => {
      it('Then the refusal lists them sorted', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a' as FilePath, blobId),
          treeEntry(FILE_MODE.REGULAR, 'b' as FilePath, blobId),
          treeEntry(FILE_MODE.REGULAR, 'c' as FilePath, blobId),
        ]);
        const index = await indexOf(
          ctx,
          await Promise.all(
            ['c', 'a', 'b'].map((p) => edited(ctx, p, 'edited', { skipWorktree: true })),
          ).then((entries) => entries.sort((x, y) => (x.path < y.path ? -1 : 1))),
        );
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, { targetTree: treeId, currentIndex: index, ...FORCED }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a', 'b', 'c'],
          untracked: [],
        });
      });
    });

    describe('When the restore is scoped to paths', () => {
      it('Then the edited flagged file is overwritten without refusal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          ...FORCED,
          paths: new Set(['a.txt' as FilePath]),
        });

        // Assert
        expect(result.written).toBe(1);
        expect(new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`))).toBe(
          'committed',
        );
      });
    });

    describe('When forceRewriteAll is off', () => {
      it('Then the edited flagged file is overwritten without refusal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree: treeId, currentIndex: index, force: true });

        // Assert
        expect(result.written).toBe(1);
      });
    });

    describe('When force is off', () => {
      it('Then the edited path is listed once', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { assumeValid: true }),
        ]);
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, { targetTree: treeId, currentIndex: index, forceRewriteAll: true }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
      });
    });

    describe('When sparse checkout excludes the edited flagged path', () => {
      it('Then it does not refuse and the entry stays skip-worktree', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          ...FORCED,
          sparse: () => false,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.flags.skipWorktree)).toEqual([true]);
      });
    });

    describe('When sparse checkout includes the edited flagged path', () => {
      it('Then it refuses naming the path', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'a.txt', 'edited', { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, { targetTree: treeId, currentIndex: index, ...FORCED, sparse: () => true }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
      });
    });

    describe('When untracked occupants are protected', () => {
      it('Then one refusal carries the flagged path and the untracked one', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f' as FilePath, blobId),
          treeEntry(FILE_MODE.REGULAR, 'g' as FilePath, blobId),
        ]);
        const index = await indexOf(ctx, [
          await edited(ctx, 'f', 'edited', { skipWorktree: true }),
        ]);
        await ctx.fs.write(`${ctx.layout.workDir}/g`, new TextEncoder().encode('mine'));
        const sut = materializeTree;

        // Act
        const error = await refusalOf(() =>
          sut(ctx, {
            targetTree: treeId,
            currentIndex: index,
            ...FORCED,
            untrackedOccupants: 'protect',
          }),
        );

        // Assert
        expect(error.data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['f'],
          untracked: ['g'],
        });
      });
    });

    describe('When the flagged file is up to date', () => {
      it('Then the target is written without refusal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldId = await writeBlob(ctx, 'old');
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('old'));
        const index = await indexOf(ctx, [
          await flaggedEntry(ctx, 'a.txt', oldId, { skipWorktree: true }),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree: treeId, currentIndex: index, ...FORCED });

        // Assert
        expect(result.written).toBe(1);
      });
    });
  });

  describe('Given a stale noop entry with a clean-content working-tree file AND forceRewriteAll: true, force: false', () => {
    describe('When materializeTree runs', () => {
      it('Then the upgraded entry goes through the tracked-dirty guard (kind is update, not add)', async () => {
        // Arrange — index has 'committed', working tree has 'committed' (clean per
        // the index's previousId hash check). forceRewriteAll upgrades the noop to
        // 'update'; force: false runs the dirty-tree guard. The 'update' branch of
        // the guard hashes the file and compares to previousId → match → no throw.
        //
        // If the upgrade mutated the kind to 'add' instead, the same code path
        // would run isUntrackedClash (file exists → throw CHECKOUT_OVERWRITE_DIRTY).
        // So this test discriminates 'update' from 'add' for the upgraded entry.
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const indexWithMatch: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('a.txt', blobId)],
        };
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('committed'));

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: indexWithMatch,
          force: false,
          forceRewriteAll: true,
        });

        // Assert
        expect(result.written).toBe(1);
      });
    });
  });

  describe('Given a noop entry without forceRewriteAll', () => {
    describe('When materializeTree runs', () => {
      it('Then the path is left alone', async () => {
        // Arrange — same setup, but `forceRewriteAll` omitted. Default behaviour
        // must preserve checkout semantics: clean (per the index)
        // files are never spuriously rewritten.
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'committed');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);
        const indexWithMatch: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('a.txt', blobId)],
        };
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('dirty'));

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: indexWithMatch,
          force: true,
        });

        // Assert — no writes (noop preserved), file stays dirty.
        expect(result.written).toBe(0);
        const onDisk = new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`));
        expect(onDisk).toBe('dirty');
      });
    });
  });

  describe('Given forceRewriteAll: true with multiple noop entries', () => {
    describe('When materializeTree runs', () => {
      it('Then progress total reports them as upgraded updates', async () => {
        // Arrange — three paths that all match the index (so all three would be
        // noops without forceRewriteAll). With it, all three upgrade to updates,
        // and applyChangeset reports them in `total = stats.add + update + delete`.
        // This pins tallyStats' `stats[entry.kind] += 1` — a mutation to `-= 1`
        // would surface as a negative/zero progress total.
        const progress = recordingProgress();
        const ctx = await buildSeededContext();
        const ctxWithProgress = { ...ctx, progress: progress.reporter };
        const idA = await writeBlob(ctxWithProgress, 'A');
        const idB = await writeBlob(ctxWithProgress, 'B');
        const idC = await writeBlob(ctxWithProgress, 'C');
        const treeId = await writeTree(ctxWithProgress, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
          treeEntry(FILE_MODE.REGULAR, 'b.txt' as FilePath, idB),
          treeEntry(FILE_MODE.REGULAR, 'c.txt' as FilePath, idC),
        ]);
        const indexWithAllMatches: GitIndex = {
          ...EMPTY_INDEX,
          entries: [
            makeIndexEntry('a.txt', idA),
            makeIndexEntry('b.txt', idB),
            makeIndexEntry('c.txt', idC),
          ],
        };

        // Act
        await materializeTree(ctxWithProgress, {
          targetTree: treeId,
          currentIndex: indexWithAllMatches,
          force: true,
          forceRewriteAll: true,
        });

        // Assert — every update emits a progress tick whose `total` equals the
        // re-tallied stats sum (3 updates after upgrade, 0 add, 0 delete = 3).
        const totals = progress.events
          .filter(
            (e): e is { kind: 'update'; op: string; current: number; total: number } =>
              e.kind === 'update' && e.total !== undefined,
          )
          .map((e) => e.total);
        expect(totals).toEqual([3, 3, 3]);
      });
    });
  });

  describe('Given a scoped restore with conflict stages 1 to 3 of another path', () => {
    describe('When materializeTree runs', () => {
      it('Then every stage of the out-of-scope path is preserved in newIndexEntries', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const ids = [
          await writeBlob(ctx, 'base'),
          await writeBlob(ctx, 'ours'),
          await writeBlob(ctx, 'theirs'),
        ];
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
        ]);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [
            makeIndexEntry('conflict.txt', ids[0] as ObjectId, 1),
            makeIndexEntry('conflict.txt', ids[1] as ObjectId, 2),
            makeIndexEntry('conflict.txt', ids[2] as ObjectId, 3),
          ],
        };
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          paths: new Set(['a.txt' as FilePath]),
        });

        // Assert
        expect(result.newIndexEntries.map((e) => [e.path, e.flags.stage, e.id])).toEqual([
          ['a.txt', 0, idA],
          ['conflict.txt', 1, ids[0]],
          ['conflict.txt', 2, ids[1]],
          ['conflict.txt', 3, ids[2]],
        ]);
      });
    });
  });

  describe('Given a scoped restore of d/x over an index tracking a file d', () => {
    describe('When materializeTree runs', () => {
      it('Then the colliding entry d is dropped and only d/x remains', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idX = await writeBlob(ctx, 'x');
        const idD = await writeBlob(ctx, 'd');
        const treeId = await writeTree(ctx, [
          treeEntry(
            FILE_MODE.DIRECTORY,
            'd' as FilePath,
            await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'x' as FilePath, idX)]),
          ),
        ]);
        const index: GitIndex = { ...EMPTY_INDEX, entries: [makeIndexEntry('d', idD)] };
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          paths: new Set(['d/x' as FilePath]),
          force: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => [e.path, e.id])).toEqual([['d/x', idX]]);
      });
    });
  });

  describe('Given a scoped restore of a file d over an index tracking d/x and d/y', () => {
    describe('When materializeTree runs', () => {
      it('Then the entries beneath d are dropped and only d remains', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idD = await writeBlob(ctx, 'd');
        const treeId = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'd' as FilePath, idD)]);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [
            makeIndexEntry('d/x', await writeBlob(ctx, 'x')),
            makeIndexEntry('d/y', await writeBlob(ctx, 'y')),
          ],
        };
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree: treeId,
          currentIndex: index,
          paths: new Set(['d' as FilePath]),
          force: true,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => [e.path, e.id])).toEqual([['d', idD]]);
      });
    });
  });

  describe('Given a scoped restore with a stage-0 index entry out of scope', () => {
    describe('When materializeTree runs', () => {
      it('Then that entry IS preserved in newIndexEntries', async () => {
        // Arrange — `preserveOutOfScope` only runs in scoped mode and only pushes
        // entries whose path is NOT in `scopedPaths`. An out-of-scope stage-0 entry
        // must survive the scoped restore untouched. This exercises the loop body
        // and the `!scopedPaths.has(path)` guard's true branch.
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const idKeep = await writeBlob(ctx, 'keep');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
        ]);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('keep.txt', idKeep)],
        };

        // Act — restore only 'a.txt'; 'keep.txt' is out of scope and must persist.
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          paths: new Set(['a.txt' as FilePath]),
        });

        // Assert — both the restored path and the preserved out-of-scope path.
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['a.txt', 'keep.txt']);
        expect(result.newIndexEntries.find((e) => e.path === 'keep.txt')?.id).toBe(idKeep);
      });
    });
  });

  describe('Given a scoped restore with a stage-0 index entry IN scope', () => {
    describe('When materializeTree runs', () => {
      it('Then preserveOutOfScope does NOT also re-add it', async () => {
        // Arrange — an in-scope path that exists in both the index and the target.
        // `preserveOutOfScope`'s `!scopedPaths.has(path)` guard must be FALSE for it,
        // so it is contributed only once (via the target loop). If the guard were
        // inverted/forced true, the path would appear twice.
        const ctx = await buildSeededContext();
        const idOld = await writeBlob(ctx, 'old');
        const idNew = await writeBlob(ctx, 'new');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idNew),
        ]);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('a.txt', idOld)],
        };

        // Act — restore 'a.txt', which is also present in the index.
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          force: true,
          paths: new Set(['a.txt' as FilePath]),
        });

        // Assert — 'a.txt' appears exactly once.
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['a.txt']);
      });
    });
  });

  describe('Given a target tree whose entries sort differently from insertion order', () => {
    describe('When materializeTree runs', () => {
      it('Then newIndexEntries are in strict ascending path order', async () => {
        // Arrange — three blobs written to a tree. `writeTree` canonicalises tree
        // entry order, but `mergeNewIndexEntries` sorts the merged list explicitly.
        // Providing scrambled names and asserting strict ascending order pins the
        // `.sort()` call and its comparator: dropping the sort, inverting the
        // `-1`/`1` results, or forcing either ternary branch yields a non-ascending
        // (or fully descending) result.
        const ctx = await buildSeededContext();
        const idC = await writeBlob(ctx, 'C');
        const idA = await writeBlob(ctx, 'A');
        const idB = await writeBlob(ctx, 'B');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'c.txt' as FilePath, idC),
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
          treeEntry(FILE_MODE.REGULAR, 'b.txt' as FilePath, idB),
        ]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
        });

        // Assert — exact ascending order, not descending, not unsorted.
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['a.txt', 'b.txt', 'c.txt']);
      });
    });
  });

  describe('Given a preserved out-of-scope entry that sorts before a restored path', () => {
    describe('When materializeTree runs', () => {
      it('Then the merged result stays ascending', async () => {
        // Arrange — the merged list is `[out-of-scope..., target...]`. When an
        // out-of-scope path sorts AFTER a restored path, only a real sort produces
        // ascending order. This drives the comparator's `1` (greater-than) branch
        // and the descending-detection: a dropped/inverted sort would put 'z.txt'
        // first.
        const ctx = await buildSeededContext();
        const idM = await writeBlob(ctx, 'M');
        const idZ = await writeBlob(ctx, 'Z');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'm.txt' as FilePath, idM),
        ]);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('z.txt', idZ)],
        };

        // Act — restore only 'm.txt'; 'z.txt' is preserved out of scope.
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          paths: new Set(['m.txt' as FilePath]),
        });

        // Assert — out-of-scope 'z.txt' is sorted after the restored 'm.txt'.
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['m.txt', 'z.txt']);
      });
    });
  });

  describe('Given an add entry clashing with an untracked working-tree file and force omitted', () => {
    describe('When materializeTree runs', () => {
      it('Then it throws CHECKOUT_OVERWRITE_DIRTY', async () => {
        // Arrange — `opts.force ?? false`: when `force` is omitted it must default
        // to `false`, so the dirty-tree guard runs. An untracked file already on
        // disk at a target `add` path triggers CHECKOUT_OVERWRITE_DIRTY. If the
        // nullish-coalescing default were mutated to `true`, the guard would be
        // skipped and no error thrown.
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'incoming');
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('untracked'));
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);

        // Act / Assert
        let captured: unknown;
        try {
          await materializeTree(ctx, { targetTree: treeId, currentIndex: EMPTY_INDEX });
        } catch (error) {
          captured = error;
        }
        // Assert
        expect(captured).toBeInstanceOf(Error);
        const data = (
          captured as {
            data: {
              code: string;
              localChanges: ReadonlyArray<string>;
              untracked: ReadonlyArray<string>;
            };
          }
        ).data;
        expect(data.code).toBe('CHECKOUT_OVERWRITE_DIRTY');
        expect(data.untracked).toEqual(['a.txt']);
        expect(data.localChanges).toEqual([]);
        expect((captured as Error).message).toBe(
          'CHECKOUT_OVERWRITE_DIRTY: checkout would overwrite uncommitted changes: 1 files',
        );
      });
    });
  });

  describe('Given the same add/untracked clash but force: true', () => {
    describe('When materializeTree runs', () => {
      it('Then the dirty guard is bypassed and the file is overwritten', async () => {
        // Arrange — companion to the previous test: with `force: true` explicitly
        // set, the guard is skipped and the write proceeds. This proves the guard
        // is gated on the force value, not unconditional.
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'incoming');
        await ctx.fs.write(`${ctx.layout.workDir}/a.txt`, new TextEncoder().encode('untracked'));
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, blobId),
        ]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          force: true,
        });

        // Assert
        expect(result.written).toBe(1);
        const onDisk = new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/a.txt`));
        expect(onDisk).toBe('incoming');
      });
    });
  });

  describe('Given paths filter', () => {
    describe('When materializeTree runs', () => {
      it('Then only the filtered path is affected', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const idB = await writeBlob(ctx, 'B');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
          treeEntry(FILE_MODE.REGULAR, 'b.txt' as FilePath, idB),
        ]);

        // Act — restore only 'a.txt'
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          paths: new Set(['a.txt' as FilePath]),
        });

        // Assert
        expect(result.written).toBe(1);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b.txt`)).toBe(false);
      });
    });
  });

  describe('Given a sparse matcher excluding one target path', () => {
    describe('When materializeTree runs', () => {
      it('Then the excluded path is a skip-worktree index entry with no file on disk', async () => {
        // Arrange — target tree has an in-pattern `src/a.txt` and an out-of-pattern
        // `docs/b.txt`; the sparse matcher selects only `src/`.
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const idB = await writeBlob(ctx, 'B');
        const treeId = await writeNestedTree(ctx, [
          { dir: 'docs', name: 'b.txt', id: idB },
          { dir: 'src', name: 'a.txt', id: idA },
        ]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          sparse: (path) => path.startsWith('src/'),
        });

        // Assert — only the in-pattern file is on disk; the excluded file is not.
        expect(result.written).toBe(1);
        expect(result.deleted).toBe(0);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        // The index keeps BOTH paths — the excluded one synthesised skip-worktree.
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['docs/b.txt', 'src/a.txt']);
        const excluded = result.newIndexEntries.find((e) => e.path === 'docs/b.txt');
        expect(excluded).toEqual({
          ctimeSeconds: 0,
          ctimeNanoseconds: 0,
          mtimeSeconds: 0,
          mtimeNanoseconds: 0,
          dev: 0,
          ino: 0,
          mode: FILE_MODE.REGULAR,
          uid: 0,
          gid: 0,
          fileSize: 0,
          id: idB,
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
          path: 'docs/b.txt',
        });
        const included = result.newIndexEntries.find((e) => e.path === 'src/a.txt');
        expect(included?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a sparse matcher excluding docs/b.txt and an index entry for it with the same blob, assume-unchanged and stat data', () => {
    describe('When materializeTree runs', () => {
      it('Then that entry keeps both and is skip-worktree', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idB = await writeBlob(ctx, 'B');
        const treeId = await writeNestedTree(ctx, [{ dir: 'docs', name: 'b.txt', id: idB }]);
        const held: IndexEntry = {
          ...makeIndexEntry('docs/b.txt', idB),
          mtimeSeconds: 1_700_000_000,
          fileSize: 1,
          flags: { ...STAGE0_FLAGS, assumeValid: true },
        };

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: { ...EMPTY_INDEX, entries: [held] },
          sparse: (path) => path.startsWith('src/'),
        });

        // Assert
        expect(result.newIndexEntries).toEqual([
          { ...held, flags: { ...held.flags, skipWorktree: true } },
        ]);
      });
    });
  });

  describe('Given a sparse matcher excluding a path git would refuse to add', () => {
    const refusalOf = async (run: () => Promise<unknown>): Promise<TsgitError['data']> => {
      try {
        await run();
      } catch (error) {
        if (error instanceof TsgitError) return error.data;
        throw error;
      }
      throw new Error('expected materializeTree to refuse');
    };

    describe('When the excluded path sits under .git', () => {
      it('Then it throws INVALID_INDEX_ENTRY, writes nothing and returns no index', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeBlob(ctx, 'x');
        const treeId = await writeNestedTree(ctx, [
          { dir: '.git', name: 'post-checkout', id },
          { dir: 'keep', name: 'a.txt', id },
        ]);

        // Act
        const data = await refusalOf(() =>
          materializeTree(ctx, {
            targetTree: treeId,
            currentIndex: EMPTY_INDEX,
            sparse: (path) => path.startsWith('keep/'),
          }),
        );

        // Assert
        expect(data).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: "'.git' component rejected",
        });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/keep/a.txt`)).toBe(false);
      });
    });

    describe('When the excluded path holds a backslash under windows path rules', () => {
      it('Then it throws INVALID_INDEX_ENTRY with the backslash reason', async () => {
        // Arrange
        const seeded = await buildSeededContext();
        const ctx = { ...seeded, windowsPathSyntax: true };
        const id = await writeBlob(ctx, 'x');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '\\.git\\hooks\\post-checkout' as FilePath, id),
          treeEntry(FILE_MODE.REGULAR, 'keep' as FilePath, id),
        ]);

        // Act
        const data = await refusalOf(() =>
          materializeTree(ctx, {
            targetTree: treeId,
            currentIndex: EMPTY_INDEX,
            sparse: (path) => path === 'keep',
          }),
        );

        // Assert
        expect(data).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          reason: 'backslash rejected under Windows path syntax',
        });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/keep`)).toBe(false);
      });
    });

    describe('When the excluded path is legitimate', () => {
      it('Then it becomes a skip-worktree entry', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeBlob(ctx, 'x');
        const treeId = await writeNestedTree(ctx, [{ dir: 'docs', name: 'b.txt', id }]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          sparse: () => false,
        });

        // Assert
        expect(result.newIndexEntries.map((e) => [e.path, e.flags.skipWorktree])).toEqual([
          ['docs/b.txt', true],
        ]);
      });
    });
  });

  describe('Given a sparse matcher excluding a path whose file is currently on disk', () => {
    describe('When materializeTree runs', () => {
      it('Then the file is deleted and its entry becomes skip-worktree', async () => {
        // Arrange — `docs/b.txt` is materialised (index entry + file on disk); the
        // new sparse matcher puts it out of pattern.
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const idB = await writeBlob(ctx, 'B');
        await ctx.fs.write(`${ctx.layout.workDir}/docs/b.txt`, new TextEncoder().encode('B'));
        const treeId = await writeNestedTree(ctx, [
          { dir: 'docs', name: 'b.txt', id: idB },
          { dir: 'src', name: 'a.txt', id: idA },
        ]);
        const index: GitIndex = { ...EMPTY_INDEX, entries: [makeIndexEntry('docs/b.txt', idB)] };

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          sparse: (path) => path.startsWith('src/'),
        });

        // Assert — the now-excluded file is removed from the working tree.
        expect(result.deleted).toBe(1);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        expect(
          result.newIndexEntries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree,
        ).toBe(true);
      });
    });
  });

  describe('Given a skip-worktree index entry for a now-in-pattern path', () => {
    describe('When materializeTree runs', () => {
      it('Then the absent file is materialised even though its id matches', async () => {
        // Arrange — the index records `src/a.txt` with the target tree's id but as
        // skip-worktree (the file is absent). A naive index→target diff would call
        // this a `noop`; the sparse path drops skip-worktree entries from the diff
        // base, so it classifies as `add` and the file IS written.
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const treeId = await writeNestedTree(ctx, [{ dir: 'src', name: 'a.txt', id: idA }]);
        const skipped = makeIndexEntry('src/a.txt', idA);
        const index: GitIndex = {
          ...EMPTY_INDEX,
          entries: [{ ...skipped, flags: { ...STAGE0_FLAGS, skipWorktree: true } }],
        };

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: index,
          sparse: (path) => path.startsWith('src/'),
        });

        // Assert — the file is written and its entry is no longer skip-worktree.
        expect(result.written).toBe(1);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a.txt`)).toBe(true);
        expect(result.newIndexEntries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(
          false,
        );
      });
    });
  });

  describe('Given a sparse matcher that includes every path', () => {
    describe('When materializeTree runs', () => {
      it('Then it behaves like a plain materialize (all written, no skip-worktree)', async () => {
        // Arrange — an all-true matcher exercises the sparse branch with an empty
        // `excluded` set; the result must match the no-sparse behaviour.
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const idB = await writeBlob(ctx, 'B');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
          treeEntry(FILE_MODE.REGULAR, 'b.txt' as FilePath, idB),
        ]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          sparse: () => true,
        });

        // Assert
        expect(result.written).toBe(2);
        expect(result.newIndexEntries.every((e) => e.flags.skipWorktree === false)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b.txt`)).toBe(true);
      });
    });
  });

  describe('Given both a paths filter and a sparse matcher', () => {
    describe('When materializeTree runs', () => {
      it('Then paths mode wins and sparse is ignored', async () => {
        // Arrange — `sparse` is honoured ONLY when `paths` is undefined. With both
        // set, path-restore semantics apply: the sparse matcher (which would
        // exclude `b.txt`) must have no effect, and `b.txt` is simply out of the
        // path scope rather than a synthesised skip-worktree entry.
        const ctx = await buildSeededContext();
        const idA = await writeBlob(ctx, 'A');
        const idB = await writeBlob(ctx, 'B');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.txt' as FilePath, idA),
          treeEntry(FILE_MODE.REGULAR, 'b.txt' as FilePath, idB),
        ]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          paths: new Set(['a.txt' as FilePath]),
          sparse: () => false,
        });

        // Assert — only the path-scoped `a.txt`; no skip-worktree `b.txt` synthesised.
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['a.txt']);
        expect(result.written).toBe(1);
      });
    });
  });

  describe('Given a target tree with a `.`-named entry, reachable now that the parse tier accepts it', () => {
    describe('When materializeTree runs', () => {
      it("Then throws INVALID_INDEX_ENTRY with the '.' segment reason", async () => {
        // Arrange — the parse tier no longer refuses this name shape; the
        // refusal moves to this boundary, the layer git itself refuses it at.
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'hostile');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '.' as FilePath, blobId),
        ]);

        // Act
        let caught: unknown;
        try {
          await materializeTree(ctx, { targetTree: treeId, currentIndex: EMPTY_INDEX });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data).toEqual({
          code: 'INVALID_INDEX_ENTRY',
          offset: -1,
          reason: "'.' segment rejected",
        });
      });
    });
  });

  describe('Given a target tree with a `..`-named entry, reachable now that the parse tier accepts it', () => {
    describe('When materializeTree runs', () => {
      it("Then throws INVALID_INDEX_ENTRY with the '..' segment reason", async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'hostile');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '..' as FilePath, blobId),
        ]);

        // Act
        let caught: unknown;
        try {
          await materializeTree(ctx, { targetTree: treeId, currentIndex: EMPTY_INDEX });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data).toEqual({
          code: 'INVALID_INDEX_ENTRY',
          offset: -1,
          reason: "'..' segment rejected",
        });
      });
    });
  });

  describe('Given a process filter driver and checkout metadata', () => {
    describe('When materializeTree checks out a file', () => {
      it('Then the process is told the pathname, ref, commit and blob in git’s order', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'HELLO');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'a.y' as FilePath, blobId),
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=myf\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[filter "myf"]\n\tprocess = proc\n');
        const pkt = (text: string): string =>
          `${(text.length + 4).toString(16).padStart(4, '0')}${text}`;
        const { runner, requests } = scriptedCommandRunner(
          new TextEncoder().encode(
            `${pkt('git-filter-server\n')}${pkt('version=2\n')}0000${pkt('capability=smudge\n')}0000` +
              `${pkt('status=success\n')}0000${pkt('hello')}00000000`,
          ),
        );
        const treeish = 'c'.repeat(40) as ObjectId;
        const sut = materializeTree;

        // Act
        await sut(
          { ...ctx, command: runner },
          {
            targetTree: treeId,
            currentIndex: EMPTY_INDEX,
            checkoutMetadata: { ref: 'refs/heads/other', treeish },
          },
        );

        // Assert
        expect(new TextDecoder().decode(requests[0]?.stdin)).toContain(
          `${pkt('command=smudge\n')}${pkt('pathname=a.y\n')}${pkt('ref=refs/heads/other\n')}${pkt(`treeish=${treeish}\n`)}${pkt(`blob=${blobId}\n`)}0000`,
        );
      });
    });
  });

  describe('Given the index records .gitattributes eol=crlf and the work tree records eol=lf', () => {
    const setup = async () => {
      const ctx = await buildSeededContext();
      const crlfRules = await writeBlob(ctx, '*.txt eol=crlf\n');
      const fileBlob = await writeBlob(ctx, 'a\nb\n');
      const treeId = await writeTree(ctx, [
        treeEntry(FILE_MODE.REGULAR, '.gitattributes' as FilePath, crlfRules),
        treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
      ]);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.txt eol=lf\n');
      const currentIndex: GitIndex = {
        ...EMPTY_INDEX,
        entries: [makeIndexEntry('.gitattributes', crlfRules)],
      };
      return { ctx, treeId, currentIndex };
    };
    const decode = async (ctx: Awaited<ReturnType<typeof buildSeededContext>>): Promise<string> =>
      new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/f.txt`));

    describe('When materializeTree rewrites f.txt for a target tree', () => {
      it('Then f.txt is CRLF', async () => {
        // Arrange
        const { ctx, treeId, currentIndex } = await setup();
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree: treeId, currentIndex });

        // Assert
        expect(await decode(ctx)).toBe('a\r\nb\r\n');
      });
    });

    describe('When restoring paths [f.txt]', () => {
      it('Then f.txt is LF', async () => {
        // Arrange
        const { ctx, treeId, currentIndex } = await setup();
        const sut = materializeTree;

        // Act
        await sut(ctx, {
          targetTree: treeId,
          currentIndex,
          paths: new Set(['f.txt' as FilePath]),
        });

        // Assert
        expect(await decode(ctx)).toBe('a\nb\n');
      });
    });
  });

  describe('Given the current index records .gitattributes eol=crlf only at the unmerged stage 2', () => {
    describe('When restoring paths [f.txt] with no work-tree .gitattributes', () => {
      it('Then f.txt is CRLF, git reading ours for an unmerged .gitattributes', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('.gitattributes', rules, 2)],
        };
        const sut = materializeTree;

        // Act
        await sut(ctx, {
          targetTree: treeId,
          currentIndex,
          paths: new Set(['f.txt' as FilePath]),
        });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given a target tree whose .gitattributes eol=crlf the sparse matcher excludes', () => {
    describe('When materializeTree switches to it', () => {
      it('Then the excluded rules still govern the included f.txt', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '.gitattributes' as FilePath, rules),
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        const sut = materializeTree;

        // Act
        await sut(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          sparse: (path) => path === 'f.txt',
        });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given the current index records .gitattributes eol=crlf that the restored paths name but the target lacks', () => {
    describe('When restoring paths [.gitattributes, f.txt]', () => {
      it('Then the deleted rules no longer apply to f.txt', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('.gitattributes', rules)],
        };
        const sut = materializeTree;

        // Act
        await sut(ctx, {
          targetTree: treeId,
          currentIndex,
          paths: new Set(['.gitattributes' as FilePath, 'f.txt' as FilePath]),
        });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\nb\n');
      });
    });
  });

  describe("Given a target tree that introduces '*.txt eol=crlf' over an empty index", () => {
    describe('When materializeTree switches to it', () => {
      it('Then the switch writes f.txt CRLF', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '.gitattributes' as FilePath, rules),
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree: treeId, currentIndex: EMPTY_INDEX });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given the current index records .gitattributes eol=crlf that the target tree deletes', () => {
    describe('When materializeTree switches to the target', () => {
      it('Then f.txt is written as stored, the deleted rules no longer apply', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('.gitattributes', rules)],
        };
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree: treeId, currentIndex, force: true });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\nb\n');
      });
    });
  });

  describe('Given only an untracked work-tree .gitattributes eol=crlf', () => {
    describe('When materializeTree rewrites every path reset-style', () => {
      it('Then the work-tree file is the fallback and f.txt is CRLF', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.txt eol=crlf\n');
        const sut = materializeTree;

        // Act
        await sut(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
          forceRewriteAll: true,
          force: true,
        });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given a nested dir/.gitattributes eol=crlf introduced by the target tree', () => {
    describe('When materializeTree switches to it', () => {
      it('Then dir/f.txt is CRLF', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileBlob = await writeBlob(ctx, 'a\nb\n');
        const subTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, '.gitattributes' as FilePath, rules),
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as FilePath, fileBlob),
        ]);
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.DIRECTORY, 'dir' as FilePath, subTree),
        ]);
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree: treeId, currentIndex: EMPTY_INDEX });

        // Assert
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/dir/f.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given a target tree holding d/\xff and d/y', () => {
    describe('When materializeTree runs on an empty index', () => {
      it('Then the raw name keeps its bytes and the plain name has none', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'x');
        const rawName = Uint8Array.of(0xff);
        const sub = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'y' as FilePath, blobId),
          treeEntry(FILE_MODE.REGULAR, rawName, blobId),
        ]);
        const treeId = await writeTree(ctx, [treeEntry(FILE_MODE.DIRECTORY, 'd' as FilePath, sub)]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
        });

        // Assert
        expect(result.newIndexEntries).toHaveLength(2);
        const plain = result.newIndexEntries.find((e) => e.path === 'd/y');
        expect(plain !== undefined && 'pathBytes' in plain).toBe(false);
        const raw = result.newIndexEntries.find((e) => e.pathBytes !== undefined);
        expect(raw?.pathBytes).toStrictEqual(Uint8Array.of(0x64, 0x2f, 0xff));
      });
    });
  });

  describe('Given a target tree holding raw \xff.txt and literal U+FFFD .txt', () => {
    describe('When materializeTree runs on an empty index', () => {
      it('Then two index entries come back, one carrying the raw bytes', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeBlob(ctx, 'x');
        const raw = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
        const treeId = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, raw, blobId),
          treeEntry(FILE_MODE.REGULAR, '\uFFFD.txt' as FilePath, blobId),
        ]);

        // Act
        const result = await materializeTree(ctx, {
          targetTree: treeId,
          currentIndex: EMPTY_INDEX,
        });

        // Assert
        expect(result.newIndexEntries).toHaveLength(2);
        expect(result.newIndexEntries.filter((e) => e.pathBytes !== undefined)).toHaveLength(1);
        expect(
          result.newIndexEntries.find((e) => e.pathBytes !== undefined)?.pathBytes,
        ).toStrictEqual(raw);
      });
    });
  });

  describe('Given an index and a target tree both holding raw \xff.txt and literal U+FFFD .txt', () => {
    describe('When materializeTree runs scoped to the well-formed U+FFFD .txt path', () => {
      it('Then the raw entry keeps its id and bytes while the literal one is updated', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const oldBlob = await writeBlob(ctx, 'old');
        const rawBlob = await writeBlob(ctx, 'raw-new');
        const literalBlob = await writeBlob(ctx, 'literal-new');
        const raw = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
        const targetTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, raw, rawBlob),
          treeEntry(FILE_MODE.REGULAR, '\uFFFD.txt' as FilePath, literalBlob),
        ]);
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [
            { ...makeIndexEntry('\uFFFD.txt', oldBlob), pathBytes: raw },
            makeIndexEntry('\uFFFD.txt', oldBlob),
          ],
        };

        // Act
        const result = await materializeTree(ctx, {
          targetTree,
          currentIndex,
          force: true,
          forceRewriteAll: true,
          paths: new Set(['\uFFFD.txt' as FilePath]),
        });

        // Assert
        const lossy = result.newIndexEntries.find((e) => e.pathBytes !== undefined);
        const literal = result.newIndexEntries.find((e) => e.pathBytes === undefined);
        expect(result.newIndexEntries).toHaveLength(2);
        expect(lossy?.id).toBe(oldBlob);
        expect(lossy?.pathBytes).toStrictEqual(raw);
        expect(literal?.id).toBe(literalBlob);
      });
    });
  });
});

describe('materializeTree carrying staged changes (headTree)', () => {
  type SeededContext = Awaited<ReturnType<typeof buildSeededContext>>;

  const flatTree = (
    ctx: SeededContext,
    files: Readonly<Record<string, ObjectId>>,
  ): Promise<ObjectId> =>
    writeTree(
      ctx,
      Object.entries(files).map(([name, id]) => treeEntry(FILE_MODE.REGULAR, name as FilePath, id)),
    );

  const writeWork = async (ctx: SeededContext, name: string, body: string): Promise<void> => {
    await ctx.fs.write(`${ctx.layout.workDir}/${name}`, new TextEncoder().encode(body));
  };

  const readWork = async (ctx: SeededContext, name: string): Promise<string | undefined> =>
    (await ctx.fs.exists(`${ctx.layout.workDir}/${name}`))
      ? new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/${name}`))
      : undefined;

  interface Fixture {
    readonly ctx: SeededContext;
    readonly blobs: Readonly<Record<string, ObjectId>>;
    readonly headTree: ObjectId;
    readonly targetTree: ObjectId;
  }

  /** head: b=old c=same; target: b=new c=same z=zed. The work tree is checked out at head. */
  const buildFixture = async (): Promise<Fixture> => {
    const ctx = await buildSeededContext();
    const names = ['old', 'new', 'same', 'zed', 'staged'];
    const blobs: Record<string, ObjectId> = {};
    for (const name of names) blobs[name] = await writeBlob(ctx, name);
    const headTree = await flatTree(ctx, { b: blobs.old as ObjectId, c: blobs.same as ObjectId });
    const targetTree = await flatTree(ctx, {
      b: blobs.new as ObjectId,
      c: blobs.same as ObjectId,
      z: blobs.zed as ObjectId,
    });
    await writeWork(ctx, 'b', 'old');
    await writeWork(ctx, 'c', 'same');
    return { ctx, blobs, headTree, targetTree };
  };

  const indexOf = (entries: ReadonlyArray<IndexEntry>): GitIndex => ({
    ...EMPTY_INDEX,
    entries,
  });

  const refusalOf = async (run: () => Promise<unknown>): Promise<TsgitError['data']> => {
    try {
      await run();
    } catch (e) {
      return (e as TsgitError).data;
    }
    return expect.unreachable('expected a refusal');
  };

  describe('Given HEAD, the target and the index hold the same .gitattributes and the target adds f.txt', () => {
    const carriedRules = async (indexRules: string, workRules: string | undefined) => {
      const ctx = await buildSeededContext();
      const rules = await writeBlob(ctx, indexRules);
      const fileBlob = await writeBlob(ctx, 'a\nb\n');
      const headTree = await flatTree(ctx, { '.gitattributes': rules });
      const targetTree = await flatTree(ctx, { '.gitattributes': rules, 'f.txt': fileBlob });
      const currentIndex = indexOf([makeIndexEntry('.gitattributes', rules)]);
      if (workRules !== undefined) await writeWork(ctx, '.gitattributes', workRules);
      return { ctx, headTree, targetTree, currentIndex };
    };

    describe('When the work tree copy says eol=lf and the branch switch materialises', () => {
      it('Then f.txt is CRLF, the index copy governing', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await carriedRules(
          '*.txt eol=crlf\n',
          '*.txt eol=lf\n',
        );
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(await readWork(ctx, 'f.txt')).toBe('a\r\nb\r\n');
      });
    });

    describe('When the work tree copy is absent and the branch switch materialises', () => {
      it('Then f.txt is CRLF, the index copy governing', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await carriedRules(
          '*.txt eol=crlf\n',
          undefined,
        );
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(await readWork(ctx, 'f.txt')).toBe('a\r\nb\r\n');
      });
    });

    describe('When the index copy says nothing and the work tree copy says eol=crlf', () => {
      it('Then f.txt is LF, the index copy governing', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await carriedRules(
          '# none\n',
          '*.txt eol=crlf\n',
        );
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(await readWork(ctx, 'f.txt')).toBe('a\nb\n');
      });
    });
  });

  describe('Given c staged to a blob and unchanged between head and target', () => {
    describe('When the branch switch materialises', () => {
      it('Then c keeps the staged index entry and its work file', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'c', 'staged');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        const byPath = new Map(result.newIndexEntries.map((e) => [e.path, e.id]));
        expect(byPath.get('c' as FilePath)).toBe(blobs.staged);
        expect(byPath.get('b' as FilePath)).toBe(blobs.new);
        expect(byPath.get('z' as FilePath)).toBe(blobs.zed);
        expect(await readWork(ctx, 'c')).toBe('staged');
        expect(await readWork(ctx, 'b')).toBe('new');
      });
    });

    describe('When the same switch runs without a head tree', () => {
      it('Then the staged entry is overwritten by the target', async () => {
        // Arrange
        const { ctx, blobs, targetTree } = await buildFixture();
        await writeWork(ctx, 'c', 'staged');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, force: true });

        // Assert
        const byPath = new Map(result.newIndexEntries.map((e) => [e.path, e.id]));
        expect(byPath.get('c' as FilePath)).toBe(blobs.same);
      });
    });
  });

  describe('Given a new path staged that neither head nor target has', () => {
    describe('When the branch switch materialises', () => {
      it('Then the entry and the work file are kept', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'n', 'staged');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
          makeIndexEntry('n', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        const byPath = new Map(result.newIndexEntries.map((e) => [e.path, e.id]));
        expect(byPath.get('n' as FilePath)).toBe(blobs.staged);
        expect(await readWork(ctx, 'n')).toBe('staged');
      });
    });
  });

  describe('Given c deleted from the index and unchanged between head and target', () => {
    describe('When the branch switch materialises', () => {
      it('Then the deletion is kept: no entry, no work file', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        const currentIndex = indexOf([makeIndexEntry('b', blobs.old as ObjectId)]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(result.newIndexEntries.some((e) => e.path === ('c' as FilePath))).toBe(false);
        expect(await readWork(ctx, 'c')).toBeUndefined();
      });
    });
  });

  describe('Given the sparse patterns select b only', () => {
    const sparse = (path: string): boolean => path === 'b';

    describe('When c, outside the patterns, is deleted from the index and unchanged between head and target', () => {
      it('Then the deletion is kept: no entry for c', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        const currentIndex = indexOf([makeIndexEntry('b', blobs.old as ObjectId)]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        expect(result.newIndexEntries.some((e) => e.path === ('c' as FilePath))).toBe(false);
        expect(await readWork(ctx, 'c')).toBeUndefined();
      });
    });

    describe('When n, outside the patterns, is staged although neither head nor target has it', () => {
      it('Then n stays in the index as skip-worktree and its work file goes', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'n', 'staged');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
          makeIndexEntry('n', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        const staged = result.newIndexEntries.find((e) => e.path === ('n' as FilePath));
        expect(staged?.id).toBe(blobs.staged);
        expect(staged?.flags.skipWorktree).toBe(true);
        expect(await readWork(ctx, 'n')).toBeUndefined();
      });
    });
  });

  describe('Given c, outside the patterns, unchanged between head and target', () => {
    const sparse = (path: string): boolean => path === 'b';
    const WARNING =
      'The following paths are not up to date and were left despite sparse patterns:\n\tc\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.';

    describe.each([
      ['unforced', {}],
      ['forced', { force: true }],
    ])('When the %s switch materialises with c edited in the work tree', (_title, extra) => {
      it('Then c keeps its entry and its edited file, with one warning', async () => {
        // Arrange
        const { ctx: seeded, blobs, headTree, targetTree } = await buildFixture();
        const warn = vi.fn();
        const ctx = { ...seeded, logger: { warn } };
        await writeWork(ctx, 'c', 'edited');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse, ...extra });

        // Assert
        const kept = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(kept?.id).toBe(blobs.same);
        expect(kept?.flags.skipWorktree).toBe(false);
        expect(await readWork(ctx, 'c')).toBe('edited');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(WARNING);
      });
    });

    describe('When the target changes c and c is edited in the work tree', () => {
      const changedCFixture = async () => {
        const { ctx: seeded, blobs, headTree } = await buildFixture();
        const targetTree = await flatTree(seeded, {
          b: blobs.old as ObjectId,
          c: blobs.new as ObjectId,
        });
        await writeWork(seeded, 'c', 'edited');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);
        return { seeded, blobs, headTree, targetTree, currentIndex };
      };

      it('Then the forced switch gives c the target id, skip-worktree, with no warning', async () => {
        // Arrange
        const { seeded, blobs, headTree, targetTree, currentIndex } = await changedCFixture();
        const warn = vi.fn();
        const ctx = { ...seeded, logger: { warn } };

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse, force: true });

        // Assert
        const entry = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(entry?.id).toBe(blobs.new);
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(warn).not.toHaveBeenCalled();
      });

      it('Then the unforced switch refuses with c', async () => {
        // Arrange
        const { seeded, headTree, targetTree, currentIndex } = await changedCFixture();
        const warn = vi.fn();
        const ctx = { ...seeded, logger: { warn } };

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() =>
          sut(ctx, { targetTree, currentIndex, headTree, sparse }),
        );

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['c'],
          untracked: [],
        });
        expect(warn).not.toHaveBeenCalled();
        expect(await readWork(ctx, 'c')).toBe('edited');
      });
    });

    describe('When c is clean in the work tree', () => {
      it('Then c becomes skip-worktree, its file goes and nothing is warned', async () => {
        // Arrange
        const { ctx: seeded, blobs, headTree, targetTree } = await buildFixture();
        const warn = vi.fn();
        const ctx = { ...seeded, logger: { warn } };
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        const entry = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(await readWork(ctx, 'c')).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
      });
    });

    describe('When c is already skip-worktree with an edited file', () => {
      it('Then nothing is warned', async () => {
        // Arrange
        const { ctx: seeded, blobs, headTree, targetTree } = await buildFixture();
        const warn = vi.fn();
        const ctx = { ...seeded, logger: { warn } };
        await writeWork(ctx, 'c', 'edited');
        const hidden = makeIndexEntry('c', blobs.same as ObjectId);
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          { ...hidden, flags: { ...hidden.flags, skipWorktree: true } },
        ]);

        // Act
        const sut = materializeTree;
        await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a target that only flips the mode of b to executable', () => {
    describe('When the index still equals head', () => {
      it('Then b takes the target mode in the index', async () => {
        // Arrange
        const { ctx, blobs } = await buildFixture();
        const entry = (mode: string) =>
          treeEntry(mode as typeof FILE_MODE.REGULAR, 'b' as FilePath, blobs.old as ObjectId);
        const headTree = await writeTree(ctx, [entry(FILE_MODE.REGULAR)]);
        const targetTree = await writeTree(ctx, [entry(FILE_MODE.EXECUTABLE)]);
        const currentIndex = indexOf([makeIndexEntry('b', blobs.old as ObjectId)]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        const modes = new Map(result.newIndexEntries.map((e) => [e.path, e.mode]));
        expect(modes.get('b' as FilePath)).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given b staged to a blob that is neither the head nor the target version', () => {
    describe('When the branch switch materialises', () => {
      it.each([
        ['the work file still holds the staged content', 'staged'],
        ['the work file already holds the target content', 'new'],
      ])('Then it refuses with b and touches nothing when %s', async (_title, body) => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'b', body);
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.staged as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['b'],
          untracked: [],
        });
        expect(await readWork(ctx, 'b')).toBe(body);
        expect(await readWork(ctx, 'z')).toBeUndefined();
      });
    });
  });

  describe('Given b staged to the target version', () => {
    describe('When the branch switch materialises', () => {
      it('Then it switches', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'b', 'new');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.new as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        const byPath = new Map(result.newIndexEntries.map((e) => [e.path, e.id]));
        expect(byPath.get('b' as FilePath)).toBe(blobs.new);
        expect(byPath.get('z' as FilePath)).toBe(blobs.zed);
      });
    });
  });

  describe('Given b deleted from the index where the target changes b', () => {
    describe('When the branch switch materialises', () => {
      it('Then it refuses with b', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        const currentIndex = indexOf([makeIndexEntry('c', blobs.same as ObjectId)]);

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['b'],
          untracked: [],
        });
      });
    });
  });

  describe('Given z staged where the target adds a different z', () => {
    describe('When the branch switch materialises', () => {
      it('Then it refuses with z and touches nothing', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'z', 'staged');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
          makeIndexEntry('z', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['z'],
          untracked: [],
        });
        expect(await readWork(ctx, 'z')).toBe('staged');
        expect(await readWork(ctx, 'b')).toBe('old');
      });
    });
  });

  describe('Given several paths staged away from head and target', () => {
    describe('When the branch switch materialises', () => {
      it('Then every refused path is listed, sorted', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.staged as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
          makeIndexEntry('z', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toMatchObject({ localChanges: ['b', 'z'] });
      });
    });
  });

  describe('Given a sparse switch and c staged inside the pattern', () => {
    describe('When the branch switch materialises', () => {
      it('Then c keeps the staged entry', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await writeWork(ctx, 'c', 'staged');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.staged as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, {
          targetTree,
          currentIndex,
          headTree,
          sparse: () => true,
        });

        // Assert
        const kept = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(kept?.id).toBe(blobs.staged);
        expect(await readWork(ctx, 'c')).toBe('staged');
      });
    });
  });

  describe('Given a sparse switch and c outside the pattern, unchanged', () => {
    describe('When the branch switch materialises', () => {
      it('Then c becomes skip-worktree at the target version', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, {
          targetTree,
          currentIndex,
          headTree,
          sparse: (path) => path !== 'c',
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['b', 'c', 'z']);
        const moved = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(moved?.id).toBe(blobs.same);
        expect(moved?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a sparse switch and c outside the pattern, present and clean', () => {
    describe.each([
      ['unchanged', 'same'],
      ['changed', 'zed'],
    ])('When the target leaves c %s', (_, targetBlob) => {
      it('Then the work file of c is read once', async () => {
        // Arrange
        const { ctx, blobs, headTree } = await buildFixture();
        const targetTree = await flatTree(ctx, {
          b: blobs.new as ObjectId,
          c: blobs[targetBlob] as ObjectId,
        });
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);
        const read = vi.spyOn(ctx.fs, 'read');
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree, currentIndex, headTree, sparse: (path) => path !== 'c' });

        // Assert
        const reads = read.mock.calls.filter(([path]) => path === `${ctx.layout.workDir}/c`);
        expect(reads).toHaveLength(1);
      });
    });
  });

  describe.each([
    ['a regular file', async (_ctx: SeededContext): Promise<void> => undefined, FILE_MODE.REGULAR],
    [
      'a symlink',
      async (ctx: SeededContext): Promise<void> => {
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await ctx.fs.symlink('same', `${ctx.layout.workDir}/c`);
      },
      FILE_MODE.SYMLINK,
    ],
  ])(
    'Given a sparse switch and c outside the pattern, %s matching its recorded stat',
    (_, arrangeWork, mode) => {
      describe('When the branch switch materialises with an index older than the file', () => {
        it('Then the work file of c is neither read nor followed', async () => {
          // Arrange
          const { ctx, blobs, headTree, targetTree } = await buildFixture();
          await arrangeWork(ctx);
          const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/c`);
          const recorded: IndexEntry = {
            ...makeIndexEntry('c', blobs.same as ObjectId),
            mode,
            ...recordedStatOf(stat),
          };
          const currentIndex: GitIndex = {
            ...indexOf([makeIndexEntry('b', blobs.old as ObjectId), recorded]),
            indexMtime: { seconds: 2 ** 31, nanoseconds: 0 },
          };
          const read = vi.spyOn(ctx.fs, 'read');
          const readlink = vi.spyOn(ctx.fs, 'readlink');
          const sut = materializeTree;

          // Act
          await sut(ctx, { targetTree, currentIndex, headTree, sparse: (path) => path !== 'c' });

          // Assert
          const touched = [...read.mock.calls, ...readlink.mock.calls].filter(
            ([path]) => path === `${ctx.layout.workDir}/c`,
          );
          expect(touched).toEqual([]);
        });
      });
    },
  );

  describe('Given a sparse switch and c outside the pattern, with its work file absent', () => {
    describe('When the branch switch materialises', () => {
      it('Then c is retired and nothing is refused', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree,
          currentIndex,
          headTree,
          sparse: (path) => path !== 'c',
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['b', 'c', 'z']);
        expect(result.deleted).toBe(1);
      });
    });
  });

  describe('Given a sparse switch and c outside the pattern, with an untracked directory at its path', () => {
    describe('When the branch switch materialises', () => {
      it('Then c keeps its entry and its directory, with one warning', async () => {
        // Arrange
        const { ctx: seeded, blobs, headTree, targetTree } = await buildFixture();
        const warn = vi.fn();
        const ctx = { ...seeded, logger: { warn } };
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await writeWork(ctx, 'c/x', 'untracked');
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          makeIndexEntry('c', blobs.same as ObjectId),
        ]);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree,
          currentIndex,
          headTree,
          sparse: (path) => path !== 'c',
        });

        // Assert
        const kept = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(kept?.id).toBe(blobs.same);
        expect(kept?.flags.skipWorktree).toBe(false);
        expect(await readWork(ctx, 'c/x')).toBe('untracked');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          'The following paths are not up to date and were left despite sparse patterns:\n\tc\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.',
        );
      });
    });
  });

  describe('Given a sparse switch and c skip-worktree in the index, deleted by the target', () => {
    describe('When the index still equals head', () => {
      it('Then c leaves the index and only b remains', async () => {
        // Arrange
        const { ctx, blobs, headTree } = await buildFixture();
        const targetTree = await flatTree(ctx, { b: blobs.old as ObjectId });
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        const hidden = makeIndexEntry('c', blobs.same as ObjectId);
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          { ...hidden, flags: { ...hidden.flags, skipWorktree: true } },
        ]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, {
          targetTree,
          currentIndex,
          headTree,
          sparse: (path) => path === 'b',
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['b']);
      });
    });
  });

  describe('Given a sparse switch and c skip-worktree and edited, deleted by the target', () => {
    const hiddenC = (id: ObjectId): IndexEntry => {
      const entry = makeIndexEntry('c', id);
      return { ...entry, flags: { ...entry.flags, skipWorktree: true } };
    };

    const buildHidden = async (sparse: (path: string) => boolean = (path) => path === 'b') => {
      const { ctx, blobs, headTree } = await buildFixture();
      const targetTree = await flatTree(ctx, { b: blobs.old as ObjectId });
      await writeWork(ctx, 'c', 'edited');
      const currentIndex = indexOf([
        makeIndexEntry('b', blobs.old as ObjectId),
        hiddenC(blobs.same as ObjectId),
      ]);
      return { ctx, opts: { targetTree, currentIndex, headTree, sparse } };
    };

    describe('When hidden deletions are removed', () => {
      it('Then the file of c is gone and c leaves the index', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const sut = materializeTreeJudging;

        // Act
        const result = await sut(ctx, opts, 'oneway', 'remove');

        // Assert
        expect(await readWork(ctx, 'c')).toBeUndefined();
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['b']);
      });
    });

    describe('When hidden deletions are left', () => {
      it('Then the file of c stays and c leaves the index', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const sut = materializeTreeJudging;

        // Act
        const result = await sut(ctx, opts, 'oneway', 'leave');

        // Assert
        expect(await readWork(ctx, 'c')).toBe('edited');
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['b']);
      });
    });

    describe('When the caller does not say what becomes of hidden deletions', () => {
      it('Then the file of c stays', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const sut = materializeTreeJudging;

        // Act
        await sut(ctx, opts, 'oneway');

        // Assert
        expect(await readWork(ctx, 'c')).toBe('edited');
      });
    });

    describe('When hidden deletions are removed and the patterns select c', () => {
      it('Then the file of c stays', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden(() => true);
        const sut = materializeTreeJudging;

        // Act
        await sut(ctx, opts, 'oneway', 'remove');

        // Assert
        expect(await readWork(ctx, 'c')).toBe('edited');
      });
    });

    describe('When hidden deletions are removed and there are no patterns', () => {
      it('Then c is refused as a local change and its file stays', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const { sparse: _sparse, ...unfiltered } = opts;
        const sut = materializeTreeJudging;

        // Act
        const data = await refusalOf(() => sut(ctx, unfiltered, 'oneway', 'remove'));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['c'],
          untracked: [],
        });
        expect(await readWork(ctx, 'c')).toBe('edited');
      });
    });

    describe('When hidden deletions are removed and the file of c is already gone', () => {
      it('Then c counts as deleted and leaves the index', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        const sut = materializeTreeJudging;

        // Act
        const result = await sut(ctx, opts, 'oneway', 'remove');

        // Assert
        expect(result.deleted).toBe(1);
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['b']);
      });
    });

    describe('When hidden deletions are removed and a directory of untracked files stands at c', () => {
      it('Then c is refused as untracked and the files stay', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        await writeWork(ctx, 'c/u', 'mine');
        const sut = materializeTreeJudging;

        // Act
        const data = await refusalOf(() => sut(ctx, opts, 'oneway', 'remove'));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['c'],
        });
        expect(await readWork(ctx, 'c/u')).toBe('mine');
      });
    });

    describe('When hidden deletions are removed and the hidden file d/c is gone from its empty directory', () => {
      it('Then the directory is removed', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const [b, c] = opts.currentIndex.entries as [IndexEntry, IndexEntry];
        const headTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'b' as FilePath, b.id),
          treeEntry(FILE_MODE.DIRECTORY, 'd' as FilePath, await flatTree(ctx, { c: c.id })),
        ]);
        const currentIndex = indexOf([b, { ...c, path: 'd/c' as FilePath }]);
        await ctx.fs.mkdir(`${ctx.layout.workDir}/d`);
        const sut = materializeTreeJudging;

        // Act
        await sut(ctx, { ...opts, headTree, currentIndex }, 'oneway', 'remove');

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d`)).toBe(false);
      });
    });

    describe('When hidden deletions are removed and the target keeps c as head has it', () => {
      it('Then the file of c stays and c keeps its skip-worktree entry', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const sut = materializeTreeJudging;

        // Act
        const result = await sut(ctx, { ...opts, targetTree: opts.headTree }, 'oneway', 'remove');

        // Assert
        expect(await readWork(ctx, 'c')).toBe('edited');
        const kept = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(kept?.flags.skipWorktree).toBe(true);
      });
    });

    describe('When hidden deletions are removed and the target changes c', () => {
      it('Then the file of c stays and c takes the entry of the target', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const changed = await writeBlob(ctx, 'zed');
        const targetTree = await flatTree(ctx, { c: changed });
        const sut = materializeTreeJudging;

        // Act
        const result = await sut(ctx, { ...opts, targetTree }, 'oneway', 'remove');

        // Assert
        expect(await readWork(ctx, 'c')).toBe('edited');
        const kept = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(kept?.id).toBe(changed);
      });
    });

    describe('When hidden deletions are removed and c is staged, in neither head nor the target', () => {
      it('Then the file of c stays and c keeps its skip-worktree entry', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const sut = materializeTreeJudging;

        // Act
        const result = await sut(ctx, { ...opts, headTree: opts.targetTree }, 'oneway', 'remove');

        // Assert
        expect(await readWork(ctx, 'c')).toBe('edited');
        const kept = result.newIndexEntries.find((e) => e.path === ('c' as FilePath));
        expect(kept?.flags.skipWorktree).toBe(true);
      });
    });

    describe('When hidden deletions are removed and c lost its skip-worktree bit', () => {
      it('Then c is refused as a local change and its file stays', async () => {
        // Arrange
        const { ctx, opts } = await buildHidden();
        const [b, c] = opts.currentIndex.entries as [IndexEntry, IndexEntry];
        const currentIndex = indexOf([b, { ...c, flags: { ...c.flags, skipWorktree: false } }]);
        const sut = materializeTreeJudging;

        // Act
        const data = await refusalOf(() => sut(ctx, { ...opts, currentIndex }, 'oneway', 'remove'));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['c'],
          untracked: [],
        });
        expect(await readWork(ctx, 'c')).toBe('edited');
      });
    });
  });

  describe('Given a sparse switch and c skip-worktree in the index, now inside the pattern', () => {
    describe('When the branch switch materialises', () => {
      it('Then c is materialised', async () => {
        // Arrange
        const { ctx, blobs, headTree, targetTree } = await buildFixture();
        await ctx.fs.rm(`${ctx.layout.workDir}/c`);
        const hidden = makeIndexEntry('c', blobs.same as ObjectId);
        const currentIndex = indexOf([
          makeIndexEntry('b', blobs.old as ObjectId),
          { ...hidden, flags: { ...hidden.flags, skipWorktree: true } },
        ]);

        // Act
        const sut = materializeTree;
        await sut(ctx, { targetTree, currentIndex, headTree, sparse: () => true });

        // Assert
        expect(await readWork(ctx, 'c')).toBe('same');
      });
    });
  });

  describe('Given a staged file d neither head nor target has, and a target writing d/x', () => {
    type IgnoreCase = 'unset' | 'true' | 'false';

    const writeIgnoreCase = async (ctx: SeededContext, value: IgnoreCase): Promise<void> => {
      if (value === 'unset') return;
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\tignorecase = ${value}\n`);
    };

    const buildStagedFile = async (value: IgnoreCase) => {
      const ctx = await buildSeededContext();
      const names = ['f', 'x', 's'];
      const blobs: Record<string, ObjectId> = {};
      for (const name of names) blobs[name] = await writeBlob(ctx, name);
      const headTree = await flatTree(ctx, { f: blobs.f as ObjectId });
      const dirTree = await writeTree(ctx, [
        treeEntry(FILE_MODE.REGULAR, 'x' as FilePath, blobs.x as ObjectId),
      ]);
      const targetTree = await writeTree(ctx, [
        treeEntry(FILE_MODE.REGULAR, 'f' as FilePath, blobs.f as ObjectId),
        treeEntry(FILE_MODE.DIRECTORY, 'd' as FilePath, dirTree),
      ]);
      await writeWork(ctx, 'f', 'f');
      await writeWork(ctx, 'd', 's');
      await writeIgnoreCase(ctx, value);
      const dEntry = indexEntryFromStat(
        await ctx.fs.lstat(`${ctx.layout.workDir}/d`),
        FILE_MODE.REGULAR,
        blobs.s as ObjectId,
        'd' as FilePath,
      );
      const currentIndex = indexOf([makeIndexEntry('f', blobs.f as ObjectId), dEntry]);
      return { ctx, headTree, targetTree, currentIndex };
    };

    describe.each(['unset', 'false'] as const)('When ignorecase is %s', (value) => {
      it('Then it refuses d as an untracked occupant', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildStagedFile(value);

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['d'],
        });
        expect(await readWork(ctx, 'd')).toBe('s');
      });
    });

    describe('When ignorecase is true and d is unchanged since staging', () => {
      it('Then d leaves the index and d/x is written', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildStagedFile('true');

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['d/x', 'f']);
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/d`)).isDirectory).toBe(true);
        expect(await readWork(ctx, 'd/x')).toBe('x');
      });
    });

    const buildExecutableStagedFile = async (fileModeLine: string) => {
      const staged = await buildStagedFile('true');
      await staged.ctx.fs.writeUtf8(
        `${staged.ctx.layout.gitDir}/config`,
        `[core]\n\tignorecase = true\n${fileModeLine}`,
      );
      invalidateConfigCache(staged.ctx);
      withExecutableWorkFile(staged.ctx);
      return staged;
    };

    describe('When ignorecase is true, d differs only by a set exec bit and core.filemode is false', () => {
      it('Then d leaves the index and d/x is written', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } =
          await buildExecutableStagedFile('\tfileMode = false\n');

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['d/x', 'f']);
      });
    });

    describe('When ignorecase is true, d differs only by a set exec bit and core.filemode is unset', () => {
      it('Then it refuses d as untracked', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildExecutableStagedFile('');

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['d'],
        });
      });
    });

    describe('When ignorecase is true and d was modified after staging', () => {
      it('Then it refuses d as untracked, not as a local change', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildStagedFile('true');
        await writeWork(ctx, 'd', 'modified');

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['d'],
        });
        expect(await readWork(ctx, 'd')).toBe('modified');
      });
    });

    describe.each(['unset', 'true'] as const)(
      'When d is absent from disk and ignorecase is %s',
      (value) => {
        it('Then d/x is written and the index holds no d', async () => {
          // Arrange
          const { ctx, headTree, targetTree, currentIndex } = await buildStagedFile(value);
          await ctx.fs.rm(`${ctx.layout.workDir}/d`);

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, { targetTree, currentIndex, headTree });

          // Assert
          expect(result.newIndexEntries.map((e) => e.path)).toEqual(['d/x', 'f']);
          expect(await readWork(ctx, 'd/x')).toBe('x');
          expect({ written: result.written, deleted: result.deleted }).toEqual({
            written: 1,
            deleted: 0,
          });
        });
      },
    );
  });

  describe('Given head and target agree on d/x and the index stages file d in its place', () => {
    describe.each(['unset', 'true'] as const)('When ignorecase is %s', (value) => {
      it('Then d is kept and no refusal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const f = await writeBlob(ctx, 'f');
        const x = await writeBlob(ctx, 'x');
        const s = await writeBlob(ctx, 's');
        const g = await writeBlob(ctx, 'g');
        const dirTree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'x' as FilePath, x)]);
        const dirEntry = treeEntry(FILE_MODE.DIRECTORY, 'd' as FilePath, dirTree);
        const headTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f' as FilePath, f),
          dirEntry,
        ]);
        const targetTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f' as FilePath, f),
          dirEntry,
          treeEntry(FILE_MODE.REGULAR, 'g' as FilePath, g),
        ]);
        await writeWork(ctx, 'f', 'f');
        await writeWork(ctx, 'd', 's');
        if (value === 'true') {
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tignorecase = true\n');
        }
        const dEntry = indexEntryFromStat(
          await ctx.fs.lstat(`${ctx.layout.workDir}/d`),
          FILE_MODE.REGULAR,
          s,
          'd' as FilePath,
        );
        const currentIndex = indexOf([makeIndexEntry('f', f), dEntry]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['d', 'f', 'g']);
        expect(await readWork(ctx, 'd')).toBe('s');
      });
    });
  });

  const buildStagedDirectory = async () => {
    const ctx = await buildSeededContext();
    const f = await writeBlob(ctx, 'f');
    const d = await writeBlob(ctx, 'D');
    const s = await writeBlob(ctx, 's');
    const headTree = await flatTree(ctx, { f });
    const targetTree = await flatTree(ctx, { f, d });
    await writeWork(ctx, 'f', 'f');
    await writeWork(ctx, 'd/x', 's');
    const xEntry = indexEntryFromStat(
      await ctx.fs.lstat(`${ctx.layout.workDir}/d/x`),
      FILE_MODE.REGULAR,
      s,
      'd/x' as FilePath,
    );
    const currentIndex = indexOf([xEntry, makeIndexEntry('f', f)]);
    return { ctx, headTree, targetTree, currentIndex };
  };

  describe('Given a staged d/x neither head nor target has, and a target writing file d', () => {
    describe('When the branch switch materialises', () => {
      it('Then d/x leaves the index and d is written', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildStagedDirectory();

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['d', 'f']);
        expect(await readWork(ctx, 'd')).toBe('D');
      });
    });

    describe('When d/x was modified after staging', () => {
      it('Then it refuses d/x as a local change', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildStagedDirectory();
        await writeWork(ctx, 'd/x', 'modified');

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['d/x'],
          untracked: [],
        });
      });
    });

    describe('When an untracked d/u sits beside d/x', () => {
      it('Then it refuses d as untracked', async () => {
        // Arrange
        const { ctx, headTree, targetTree, currentIndex } = await buildStagedDirectory();
        await writeWork(ctx, 'd/u', 'u');

        // Act
        const sut = materializeTree;
        const data = await refusalOf(() => sut(ctx, { targetTree, currentIndex, headTree }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['d'],
        });
      });
    });
  });

  describe('a file and a directory colliding under sparse checkout', () => {
    type Pattern = (path: string) => boolean;

    interface Staged {
      readonly path: string;
      readonly skip: boolean;
      readonly onDisk: boolean;
      readonly body?: string;
    }

    interface Scenario {
      readonly staged: Staged;
      readonly target: ReadonlyArray<string>;
      readonly sparse: Pattern;
      readonly ignoreCase?: 'true' | 'false';
      readonly occupant?: string;
      readonly occupantDirectory?: string;
    }

    const targetTreeOf = async (
      ctx: SeededContext,
      blob: ObjectId,
      paths: ReadonlyArray<string>,
    ): Promise<ObjectId> => {
      const files = paths.filter((p) => !p.includes('/'));
      const nested = paths
        .filter((p) => p.includes('/'))
        .map((p) => p.split('/') as [string, string]);
      const dirs = [...new Set(nested.map(([d]) => d))];
      const dirEntries = await Promise.all(
        dirs.map(async (d) =>
          treeEntry(
            FILE_MODE.DIRECTORY,
            d as FilePath,
            await writeTree(
              ctx,
              nested
                .filter(([dir]) => dir === d)
                .map(([, name]) => treeEntry(FILE_MODE.REGULAR, name as FilePath, blob)),
            ),
          ),
        ),
      );
      return writeTree(ctx, [
        ...files.map((f) => treeEntry(FILE_MODE.REGULAR, f as FilePath, blob)),
        ...dirEntries,
      ]);
    };

    const stagedEntryOf = async (
      ctx: SeededContext,
      blob: ObjectId,
      staged: Staged,
    ): Promise<IndexEntry> => {
      const flags = { ...STAGE0_FLAGS, skipWorktree: staged.skip };
      if (!staged.onDisk) return { ...makeIndexEntry(staged.path, blob), flags };
      await writeWork(ctx, staged.path, staged.body ?? 'staged');
      const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${staged.path}`);
      const entry = indexEntryFromStat(stat, FILE_MODE.REGULAR, blob, staged.path as FilePath);
      return { ...entry, flags };
    };

    const seedSwitch = async (scenario: Scenario) => {
      const ctx = await buildSeededContext();
      const blob = await writeBlob(ctx, 'staged');
      const headTree = await targetTreeOf(ctx, blob, ['g']);
      const targetTree = await targetTreeOf(ctx, blob, ['g', ...scenario.target]);
      if (scenario.ignoreCase !== undefined) {
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          `[core]\n\tignorecase = ${scenario.ignoreCase}\n`,
        );
      }
      if (scenario.occupant !== undefined) await writeWork(ctx, 'dir', scenario.occupant);
      if (scenario.occupantDirectory !== undefined) {
        await writeWork(ctx, 'dir/other', scenario.occupantDirectory);
      }
      const staged = await stagedEntryOf(ctx, blob, scenario.staged);
      const currentIndex = indexOf([makeIndexEntry('g', blob), staged].sort(byPath));
      return { ctx, options: { targetTree, currentIndex, headTree, sparse: scenario.sparse } };
    };

    const byPath = (a: IndexEntry, b: IndexEntry): number => (a.path < b.path ? -1 : 1);

    const summaryOf = (entries: ReadonlyArray<IndexEntry>) =>
      entries.map((e) => [e.path, e.flags.skipWorktree]);

    describe.each(['true', 'false'] as const)(
      'Given a staged file dir inside the pattern, a target dir/x outside it and ignorecase %s',
      (ignoreCase) => {
        describe('When the branch switch materialises', () => {
          it('Then the index holds dir/x only and the work file dir stays', async () => {
            // Arrange
            const scenario: Scenario = {
              staged: { path: 'dir', skip: false, onDisk: true },
              target: ['dir/x'],
              sparse: (p) => p !== 'dir/x',
              ignoreCase,
            };

            const { ctx, options } = await seedSwitch(scenario);

            // Act
            const sut = materializeTree;
            const result = await sut(ctx, options);

            // Assert
            expect(summaryOf(result.newIndexEntries)).toEqual([
              ['dir/x', true],
              ['g', false],
            ]);
            expect(await readWork(ctx, 'dir')).toBe('staged');
          });
        });
      },
    );

    describe('Given a skip-worktree file dir and a target dir/x outside the pattern', () => {
      describe('When the branch switch materialises', () => {
        it('Then the index holds dir/x only', async () => {
          // Arrange
          const scenario: Scenario = {
            staged: { path: 'dir', skip: true, onDisk: false },
            target: ['dir/x'],
            sparse: (p) => p === 'g',
          };

          const { ctx, options } = await seedSwitch(scenario);

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/x', true],
            ['g', false],
          ]);
        });
      });
    });

    describe('Given a skip-worktree dir/a and a target file dir outside the pattern', () => {
      describe('When the branch switch materialises', () => {
        it('Then the index keeps dir/a and drops dir', async () => {
          // Arrange
          const scenario: Scenario = {
            staged: { path: 'dir/a', skip: true, onDisk: false },
            target: ['dir'],
            sparse: (p) => p === 'g',
          };

          const { ctx, options } = await seedSwitch(scenario);

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/a', true],
            ['g', false],
          ]);
        });
      });
    });

    describe('Given a skip-worktree dir/a and a target file dir inside the pattern', () => {
      const inPattern: Pattern = (p) => p === 'g' || p === 'dir' || p.startsWith('dir/');
      const scenario: Scenario = {
        staged: { path: 'dir/a', skip: true, onDisk: false },
        target: ['dir'],
        sparse: inPattern,
      };

      describe('When nothing stands at dir on disk', () => {
        it('Then dir/a is written and the target file dir is not', async () => {
          // Arrange
          const { ctx, options } = await seedSwitch(scenario);

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/a', false],
            ['g', false],
          ]);
          expect(await readWork(ctx, 'dir/a')).toBe('staged');
        });
      });

      describe('When an untracked file already stands at dir', () => {
        it('Then dir/a joins the index unwritten and the file at dir stays', async () => {
          // Arrange
          const { ctx, options } = await seedSwitch({ ...scenario, occupant: 'untracked' });

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/a', false],
            ['g', false],
          ]);
          expect(await readWork(ctx, 'dir')).toBe('untracked');
        });
      });
    });

    describe('Given a staged dir/a inside the pattern and a target file dir outside it', () => {
      describe('When the branch switch materialises', () => {
        it('Then dir/a stays in the index and on disk and dir is not indexed', async () => {
          // Arrange
          const scenario: Scenario = {
            staged: { path: 'dir/a', skip: false, onDisk: true },
            target: ['dir'],
            sparse: (p) => p === 'g' || p.startsWith('dir/'),
          };

          const { ctx, options } = await seedSwitch(scenario);

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/a', false],
            ['g', false],
          ]);
          expect(await readWork(ctx, 'dir/a')).toBe('staged');
        });
      });
    });

    describe('Given a skip-worktree dir/a, a target file dir inside the pattern and an untracked directory at dir', () => {
      describe('When the branch switch materialises', () => {
        it('Then dir/a is written beside the untracked file', async () => {
          // Arrange
          const { ctx, options } = await seedSwitch({
            staged: { path: 'dir/a', skip: true, onDisk: false },
            target: ['dir'],
            sparse: (p) => p === 'g' || p === 'dir' || p.startsWith('dir/'),
            occupantDirectory: 'untracked',
          });

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/a', false],
            ['g', false],
          ]);
          expect(await readWork(ctx, 'dir/a')).toBe('staged');
          expect(await readWork(ctx, 'dir/other')).toBe('untracked');
        });
      });
    });

    describe('Given a skip-worktree file dir absent from disk and a target dir/x inside the pattern', () => {
      describe('When the branch switch materialises', () => {
        it('Then the directory is written and dir is not indexed', async () => {
          // Arrange
          const { ctx, options } = await seedSwitch({
            staged: { path: 'dir', skip: true, onDisk: false },
            target: ['dir/x'],
            sparse: (p) => p === 'g' || p === 'dir' || p.startsWith('dir/'),
          });

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/x', false],
            ['g', false],
          ]);
          expect([result.written, result.deleted]).toEqual([1, 0]);
        });
      });
    });

    describe('Given a skip-worktree file dir absent from disk, an untracked directory dir/other and a target dir/x inside the pattern', () => {
      describe('When the branch switch materialises', () => {
        it('Then the directory is written, dir is not indexed and dir/other stays', async () => {
          // Arrange
          const { ctx, options } = await seedSwitch({
            staged: { path: 'dir', skip: true, onDisk: false },
            target: ['dir/x'],
            sparse: (p) => p === 'g' || p === 'dir' || p.startsWith('dir/'),
            occupantDirectory: 'untracked',
          });

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, options);

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/x', false],
            ['g', false],
          ]);
          expect([result.written, result.deleted]).toEqual([1, 0]);
          expect(await readWork(ctx, 'dir/other')).toBe('untracked');
        });
      });
    });

    describe.each([
      ['inside', (p: string) => p === 'g' || p === 'dir'],
      ['outside', (p: string) => p === 'g'],
    ] as const)(
      'Given a skip-worktree dir/a outside the pattern, a target file dir %s it and an untracked file at dir',
      (_side, sparse) => {
        describe('When the branch switch materialises', () => {
          it('Then dir/a stays skip-worktree and the untracked file stays', async () => {
            // Arrange
            const { ctx, options } = await seedSwitch({
              staged: { path: 'dir/a', skip: true, onDisk: false },
              target: ['dir'],
              sparse,
              occupant: 'untracked',
            });

            // Act
            const sut = materializeTree;
            const result = await sut(ctx, options);

            // Assert
            expect(summaryOf(result.newIndexEntries)).toEqual([
              ['dir/a', true],
              ['g', false],
            ]);
            expect(await readWork(ctx, 'dir')).toBe('untracked');
          });
        });
      },
    );

    describe('Given HEAD tracking a clean file dir and a target dir/x, all inside the pattern', () => {
      describe('When the branch switch materialises', () => {
        it('Then the file dir gives way to dir/x', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          const blob = await writeBlob(ctx, 'staged');
          const headTree = await targetTreeOf(ctx, blob, ['g', 'dir']);
          const targetTree = await targetTreeOf(ctx, blob, ['g', 'dir/x']);
          const tracked = await stagedEntryOf(ctx, blob, {
            path: 'dir',
            skip: false,
            onDisk: true,
          });
          const currentIndex = indexOf([tracked, makeIndexEntry('g', blob)]);
          const sparse: Pattern = (p) => p === 'g' || p === 'dir' || p.startsWith('dir/');

          // Act
          const sut = materializeTree;
          const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

          // Assert
          expect(summaryOf(result.newIndexEntries)).toEqual([
            ['dir/x', false],
            ['g', false],
          ]);
          expect(await readWork(ctx, 'dir/x')).toBe('staged');
        });
      });
    });

    describe.each([
      ['unchanged', 'staged'],
      ['modified', 'changed'],
    ])(
      'Given a staged dir/a inside the pattern, %s on disk, and a target file dir inside it',
      (_state, body) => {
        describe('When the branch switch materialises', () => {
          it('Then dir/a stays in the index and on disk and dir is not indexed', async () => {
            // Arrange
            const { ctx, options } = await seedSwitch({
              staged: { path: 'dir/a', skip: false, onDisk: true, body },
              target: ['dir'],
              sparse: (p) => p === 'g' || p === 'dir' || p.startsWith('dir/'),
            });

            // Act
            const sut = materializeTree;
            const result = await sut(ctx, options);

            // Assert
            expect(summaryOf(result.newIndexEntries)).toEqual([
              ['dir/a', false],
              ['g', false],
            ]);
            expect(await readWork(ctx, 'dir/a')).toBe(body);
          });
        });
      },
    );

    describe.each([
      ['a staged file', false],
      ['a skip-worktree file', true],
    ])('Given %s dir inside the pattern and a target dir/x inside it', (_kind, skip) => {
      describe.each(['true', 'false'] as const)('And ignorecase %s', (ignoreCase) => {
        describe.each([
          ['unchanged', 'staged'],
          ['differing', 'changed'],
        ])('When the file on disk is %s', (_state, body) => {
          it('Then the directory replaces the file and dir is not indexed', async () => {
            // Arrange
            const { ctx, options } = await seedSwitch({
              staged: { path: 'dir', skip, onDisk: true, body },
              target: ['dir/x'],
              sparse: (p) => p === 'g' || p === 'dir' || p.startsWith('dir/'),
              ignoreCase,
            });

            // Act
            const sut = materializeTree;
            const result = await sut(ctx, options);

            // Assert
            expect(summaryOf(result.newIndexEntries)).toEqual([
              ['dir/x', false],
              ['g', false],
            ]);
            expect(await readWork(ctx, 'dir/x')).toBe('staged');
          });
        });
      });
    });
  });

  describe('Given kept entries é-x, é/a and é0 and a target writing the file é', () => {
    describe('When the branch switch materialises', () => {
      it('Then only é/a, the entry beneath é, is displaced', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blob = await writeBlob(ctx, 'staged');
        const names = ['é-x', 'é/a', 'é0'];
        const staged: IndexEntry[] = [];
        for (const name of names) {
          await writeWork(ctx, name, 'staged');
          const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${name}`);
          staged.push(indexEntryFromStat(stat, FILE_MODE.REGULAR, blob, name as FilePath));
        }
        const headTree = await flatTree(ctx, { g: blob });
        const targetTree = await flatTree(ctx, { g: blob, é: blob });
        const currentIndex = indexOf([makeIndexEntry('g', blob), ...staged]);

        // Act
        const sut = materializeTree;
        const result = await sut(ctx, { targetTree, currentIndex, headTree });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['g', 'é', 'é-x', 'é0']);
        expect(await readWork(ctx, 'é-x')).toBe('staged');
        expect(await readWork(ctx, 'é0')).toBe('staged');
      });
    });
  });
});

describe('materializeTree out-of-pattern movers whose leading path was replaced', () => {
  type SeededContext = Awaited<ReturnType<typeof buildSeededContext>>;

  const writeWork = async (ctx: SeededContext, name: string, body: string): Promise<void> => {
    await ctx.fs.write(`${ctx.layout.workDir}/${name}`, new TextEncoder().encode(body));
  };

  const readWork = async (ctx: SeededContext, name: string): Promise<string | undefined> =>
    (await ctx.fs.exists(`${ctx.layout.workDir}/${name}`))
      ? new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/${name}`))
      : undefined;

  const sparse = (path: string): boolean => path.startsWith('b/');
  const LEFT_WARNING =
    'The following paths are not up to date and were left despite sparse patterns:\n\ta/f\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.';

  const buildSwitch = async (mode: FileMode) => {
    const seeded = await buildSeededContext();
    const warn = vi.fn();
    const ctx = { ...seeded, logger: { warn } };
    const af = await writeBlob(ctx, 'target');
    const bOld = await writeBlob(ctx, 'old');
    const bNew = await writeBlob(ctx, 'new');
    const tree = async (b: ObjectId): Promise<ObjectId> => {
      const a = await writeTree(ctx, [treeEntry(mode, 'f' as FilePath, af)]);
      const bDir = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'f' as FilePath, b)]);
      return writeTree(ctx, [
        treeEntry(FILE_MODE.DIRECTORY, 'a' as FilePath, a),
        treeEntry(FILE_MODE.DIRECTORY, 'b' as FilePath, bDir),
      ]);
    };
    const currentIndex: GitIndex = {
      ...EMPTY_INDEX,
      entries: [{ ...makeIndexEntry('a/f', af), mode }, makeIndexEntry('b/f', bOld)],
    };
    return {
      ctx,
      warn,
      currentIndex,
      headTree: await tree(bOld),
      targetTree: await tree(bNew),
    };
  };

  describe.each([
    {
      title: 'a symlink to an empty directory',
      arrange: async (ctx: SeededContext): Promise<void> => {
        await ctx.fs.mkdir(`${ctx.layout.workDir}/e`);
        await ctx.fs.symlink('e', `${ctx.layout.workDir}/a`);
      },
    },
    {
      title: 'a dangling symlink',
      arrange: (ctx: SeededContext): Promise<void> =>
        ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/a`),
    },
  ])('Given a/f outside the patterns and a now $title', ({ arrange }) => {
    describe('When the branch switch materialises', () => {
      it('Then a/f is retired as skip-worktree without a warning', async () => {
        // Arrange
        const { ctx, warn, currentIndex, headTree, targetTree } = await buildSwitch(
          FILE_MODE.REGULAR,
        );
        await arrange(ctx);
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        const retired = result.newIndexEntries.find((e) => e.path === ('a/f' as FilePath));
        expect(retired?.flags.skipWorktree).toBe(true);
        expect(await ctx.fs.readlink(`${ctx.layout.workDir}/a`)).toBeDefined();
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a/f outside the patterns and a regular file standing at a', () => {
    describe('When the branch switch materialises', () => {
      it('Then a/f is kept with one warning and the file at a stays', async () => {
        // Arrange
        const { ctx, warn, currentIndex, headTree, targetTree } = await buildSwitch(
          FILE_MODE.REGULAR,
        );
        await ctx.fs.write(`${ctx.layout.workDir}/a`, new TextEncoder().encode('junk'));
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        const kept = result.newIndexEntries.find((e) => e.path === ('a/f' as FilePath));
        expect(kept?.flags.skipWorktree).toBe(false);
        expect(await readWork(ctx, 'a')).toBe('junk');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(LEFT_WARNING);
      });
    });
  });

  describe('Given core.symlinks off, a/f a symlink entry outside the patterns and a regular file with its bytes', () => {
    describe('When the branch switch materialises', () => {
      it('Then a/f is retired as skip-worktree and its file goes without a warning', async () => {
        // Arrange
        const { ctx, warn, currentIndex, headTree, targetTree } = await buildSwitch(
          FILE_MODE.SYMLINK,
        );
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tsymlinks = false\n');
        await writeWork(ctx, 'a/f', 'target');
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, headTree, sparse });

        // Assert
        const retired = result.newIndexEntries.find((e) => e.path === ('a/f' as FilePath));
        expect(retired?.flags.skipWorktree).toBe(true);
        expect(await readWork(ctx, 'a/f')).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
});

describe('materializeTree unmerged paths', () => {
  describe('Given a conflicted path the target has', () => {
    describe('When materialised without force and with unmergedPaths reset', () => {
      it('Then the work file takes the target content and the index holds one stage-0 entry', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const workDir = ctx.layout.workDir;
        const theirs = await writeBlob(ctx, 'theirs');
        const target = await writeBlob(ctx, 'target');
        const targetTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'c' as FilePath, target),
        ]);
        await ctx.fs.write(`${workDir}/c`, new TextEncoder().encode('<<<<<<< markers'));
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('c', theirs, 2), makeIndexEntry('c', theirs, 3)],
        };
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        expect(new TextDecoder().decode(await ctx.fs.read(`${workDir}/c`))).toBe('target');
        expect(result.newIndexEntries.map((e) => [e.path, e.flags.stage, e.id])).toEqual([
          ['c', 0, target],
        ]);
      });
    });
  });

  describe('Given a conflicted path the target lacks', () => {
    describe('When materialised without force and with unmergedPaths reset', () => {
      it('Then the work file is deleted and the index holds no entry for it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const workDir = ctx.layout.workDir;
        const ours = await writeBlob(ctx, 'ours');
        const kept = await writeBlob(ctx, 'kept');
        const targetTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'k' as FilePath, kept),
        ]);
        await ctx.fs.write(`${workDir}/c`, new TextEncoder().encode('<<<<<<< markers'));
        const currentIndex: GitIndex = {
          ...EMPTY_INDEX,
          entries: [makeIndexEntry('c', ours, 2), makeIndexEntry('c', ours, 3)],
        };
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        expect(await ctx.fs.exists(`${workDir}/c`)).toBe(false);
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['k']);
      });
    });
  });
});

describe('materializeTree conflicted-path projection and option forwarding', () => {
  type SeededContext = Awaited<ReturnType<typeof buildSeededContext>>;

  const flatTree = (
    ctx: SeededContext,
    files: Readonly<Record<string, ObjectId>>,
  ): Promise<ObjectId> =>
    writeTree(
      ctx,
      Object.entries(files).map(([name, id]) => treeEntry(FILE_MODE.REGULAR, name as FilePath, id)),
    );

  const writeWork = async (ctx: SeededContext, name: string, body: string): Promise<void> => {
    await ctx.fs.write(`${ctx.layout.workDir}/${name}`, new TextEncoder().encode(body));
  };

  const outcomeOf = async (attempt: Promise<unknown>): Promise<unknown> => {
    try {
      await attempt;
    } catch (error) {
      return (error as TsgitError).data;
    }
    return undefined;
  };

  const indexOf = (...entries: IndexEntry[]): GitIndex => ({ ...EMPTY_INDEX, entries });

  describe('Given a restored path whose name no leading directory could share', () => {
    describe('When materializeTree restores only that path', () => {
      it('Then an unrelated out-of-scope entry is preserved', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const restored = await writeBlob(ctx, 'restored');
        const other = await writeBlob(ctx, 'other');
        const targetTree = await flatTree(ctx, { 'Stryker was here': restored });
        const currentIndex = indexOf(makeIndexEntry('other', other));
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, {
          targetTree,
          currentIndex,
          paths: new Set(['Stryker was here' as FilePath]),
        });

        // Assert
        expect(result.newIndexEntries.map((e) => e.path)).toEqual(['Stryker was here', 'other']);
      });
    });
  });

  describe('Given a merged path beside a conflicted one', () => {
    describe('When materialised with unmergedPaths reset', () => {
      it('Then only the conflicted path is written', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const a = await writeBlob(ctx, 'A');
        const c = await writeBlob(ctx, 'C');
        const targetTree = await flatTree(ctx, { a, c });
        await writeWork(ctx, 'a', 'A');
        const currentIndex = indexOf(
          makeIndexEntry('a', a),
          makeIndexEntry('c', c, 2),
          makeIndexEntry('c', c, 3),
        );
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        expect(result.written).toBe(1);
      });
    });
  });

  describe('Given a path recorded both merged and at a conflict stage', () => {
    describe('When materialised with unmergedPaths reset', () => {
      it('Then the path stays merged and nothing is written', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const c = await writeBlob(ctx, 'C');
        const stale = await writeBlob(ctx, 'stale');
        const targetTree = await flatTree(ctx, { c });
        await writeWork(ctx, 'c', 'C');
        const currentIndex = indexOf(makeIndexEntry('c', c), makeIndexEntry('c', stale, 2));
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        expect(result.written).toBe(0);
      });
    });
  });

  describe('Given a conflicted directory path whose stages are a gitlink then a file', () => {
    describe('When materialised with unmergedPaths reset and the target lacks the path', () => {
      it('Then the lowest stage decides and the untracked file inside is left standing', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeBlob(ctx, 'x');
        const kept = await writeBlob(ctx, 'kept');
        const targetTree = await flatTree(ctx, { k: kept });
        await writeWork(ctx, 'c/u', 'mine');
        const currentIndex = indexOf(
          { ...makeIndexEntry('c', id, 1), mode: FILE_MODE.GITLINK },
          makeIndexEntry('c', id, 3),
        );
        const sut = materializeTree;

        // Act
        const outcome = await outcomeOf(
          sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' }),
        );

        // Assert
        expect(outcome).toBeUndefined();
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/c/u`)).toBe(true);
      });
    });
  });

  describe('Given a conflicted raw-byte path the target lacks', () => {
    describe('When materialised with unmergedPaths reset', () => {
      it('Then the literal U+FFFD file is not touched', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeBlob(ctx, 'x');
        const kept = await writeBlob(ctx, 'kept');
        const raw = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
        const targetTree = await flatTree(ctx, { k: kept });
        await writeWork(ctx, '�.txt', 'literal');
        const currentIndex = indexOf({ ...makeIndexEntry('�.txt', id, 2), pathBytes: raw });
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/�.txt`)).toBe(true);
      });
    });
  });

  describe('Given a conflicted raw-byte path the target holds', () => {
    describe('When materialised with unmergedPaths reset', () => {
      it('Then the raw entry comes back and no literal U+FFFD file is written', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const old = await writeBlob(ctx, 'old');
        const next = await writeBlob(ctx, 'next');
        const raw = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
        const targetTree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, raw, next)]);
        const currentIndex = indexOf({ ...makeIndexEntry('�.txt', old, 2), pathBytes: raw });
        const sut = materializeTree;

        // Act
        const result = await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        expect(result.newIndexEntries.map((e) => [e.id, e.pathBytes])).toEqual([[next, raw]]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/�.txt`)).toBe(false);
      });
    });
  });

  describe('Given a conflicted B and an added b that differ only by case', () => {
    describe('When materialised with unmergedPaths reset', () => {
      it('Then the apply writes them in path order', async () => {
        // Arrange
        const progress = recordingProgress();
        const ctx = { ...(await buildSeededContext()), progress: progress.reporter };
        const id = await writeBlob(ctx, 'x');
        const targetTree = await flatTree(ctx, { B: id, b: id });
        const currentIndex = indexOf(makeIndexEntry('B', id, 2));
        const sut = materializeTree;

        // Act
        await sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' });

        // Assert
        const texts = progress.events.flatMap((e) => (e.kind === 'update' ? [e.text] : []));
        expect(texts).toEqual(['B', 'b']);
      });
    });
  });

  describe('Given a conflicted directory path holding an untracked file', () => {
    describe('When materialised with unmergedPaths reset', () => {
      it('Then it refuses the path as untracked', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeBlob(ctx, 'x');
        const kept = await writeBlob(ctx, 'kept');
        const targetTree = await flatTree(ctx, { k: kept });
        await writeWork(ctx, 'd/u', 'mine');
        const currentIndex = indexOf(makeIndexEntry('d', id, 2));
        const sut = materializeTree;

        // Act
        const outcome = await outcomeOf(
          sut(ctx, { targetTree, currentIndex, unmergedPaths: 'reset' }),
        );

        // Assert
        expect(outcome).toMatchObject({ code: 'CHECKOUT_OVERWRITE_DIRTY', untracked: ['d'] });
      });
    });
  });

  describe('Given a conflicted path with an untracked occupant', () => {
    describe('When materialised without unmergedPaths', () => {
      it('Then the path stays an add and refuses the occupant', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const c = await writeBlob(ctx, 'C');
        const targetTree = await flatTree(ctx, { c });
        await writeWork(ctx, 'c', 'mine');
        const currentIndex = indexOf(makeIndexEntry('c', c, 2));
        const sut = materializeTree;

        // Act
        const outcome = await outcomeOf(sut(ctx, { targetTree, currentIndex }));

        // Assert
        expect(outcome).toMatchObject({ code: 'CHECKOUT_OVERWRITE_DIRTY', untracked: ['c'] });
      });
    });
  });

  describe('Given an ignored file where an added file is due', () => {
    describe('When materialised with ignoredOccupants protect', () => {
      it('Then it refuses the occupant as untracked and keeps it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const f = await writeBlob(ctx, 'F');
        const ignore = await writeBlob(ctx, 'f\n');
        const targetTree = await flatTree(ctx, { f, '.gitignore': ignore });
        await writeWork(ctx, '.gitignore', 'f\n');
        await writeWork(ctx, 'f', 'mine');
        const currentIndex = indexOf(makeIndexEntry('.gitignore', ignore));
        const sut = materializeTree;

        // Act
        const outcome = await outcomeOf(
          sut(ctx, { targetTree, currentIndex, ignoredOccupants: 'protect' }),
        );

        // Assert
        expect(outcome).toMatchObject({ code: 'CHECKOUT_OVERWRITE_DIRTY', untracked: ['f'] });
      });
    });
  });

  describe('Given an untracked file where an added file is due', () => {
    describe('When materialised forced with untrackedOccupants protect', () => {
      it('Then it refuses the occupant as untracked and keeps it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const f = await writeBlob(ctx, 'F');
        const targetTree = await flatTree(ctx, { f });
        await writeWork(ctx, 'f', 'mine');
        const sut = materializeTree;

        // Act
        const outcome = await outcomeOf(
          sut(ctx, {
            targetTree,
            currentIndex: EMPTY_INDEX,
            force: true,
            untrackedOccupants: 'protect',
          }),
        );

        // Assert
        expect(outcome).toMatchObject({ code: 'CHECKOUT_OVERWRITE_DIRTY', untracked: ['f'] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/f`)).toBe(true);
      });
    });
  });
});
