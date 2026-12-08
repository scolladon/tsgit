import { describe, expect, it } from 'vitest';
import {
  pathsKeptAsOurs,
  pathsLeftAlone,
  removeHiddenDirectories,
} from '../../../../../src/application/primitives/internal/left-alone.js';
import { requireWorkTree } from '../../../../../src/application/primitives/internal/repo-state.js';
import { serializeAndHash } from '../../../../../src/application/primitives/internal/serialize-and-hash.js';
import type { FlatTreeEntry } from '../../../../../src/domain/diff/flat-tree.js';
import {
  type GitIndex,
  type IndexEntry,
  STAGE0_FLAGS,
} from '../../../../../src/domain/git-index/index.js';
import { escapedPathOf } from '../../../../../src/domain/git-index/index-path-key.js';
import type { MergeConflict } from '../../../../../src/domain/merge/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';
import { buildSeededContext } from '../fixtures.js';

const OURS_ID = 'a'.repeat(40) as ObjectId;
const THEIRS_ID = 'b'.repeat(40) as ObjectId;
const LINK_ID = 'c'.repeat(40) as ObjectId;
const BASE_ID = 'd'.repeat(40) as ObjectId;

const path = (value: string): FilePath => value as FilePath;

const treeOf = (
  entries: ReadonlyArray<readonly [string, FlatTreeEntry]>,
): ReadonlyMap<FilePath, FlatTreeEntry> =>
  new Map(entries.map(([name, entry]) => [path(name), entry]));

const OUR_FILE: FlatTreeEntry = { id: OURS_ID, mode: FILE_MODE.REGULAR };

describe('pathsKeptAsOurs', () => {
  const sut = pathsKeptAsOurs;

  describe('Given a modify/delete conflict', () => {
    describe('When the merge keeps a file', () => {
      it.each([
        {
          title: 'ours',
          conflict: { ourId: OURS_ID, ourMode: FILE_MODE.REGULAR },
          expected: ['f'],
        },
        {
          title: 'theirs',
          conflict: { theirId: THEIRS_ID, theirMode: FILE_MODE.REGULAR },
          expected: [],
        },
        {
          title: 'ours with the same id but another mode',
          conflict: {
            ourId: OURS_ID,
            ourMode: FILE_MODE.EXECUTABLE,
            mergedMode: FILE_MODE.EXECUTABLE,
          },
          expected: [],
        },
      ])('Then $title kept names $expected', async ({ conflict, expected }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          { type: 'modify-delete', path: path('f'), ...conflict },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, treeOf([['f', OUR_FILE]]));

        // Assert
        expect([...result]).toEqual(expected);
      });
    });
  });

  describe('Given a conflict holding the merged bytes', () => {
    describe('When the store holds no blob', () => {
      it.each([
        { title: 'the bytes of our blob', bytes: 'ours\n', expected: ['f'] },
        { title: 'other bytes', bytes: 'merged\n', expected: [] },
      ])('Then $title names $expected', async ({ bytes, expected }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const ours = await serializeAndHash(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('ours\n'),
          id: '' as ObjectId,
        });
        const conflicts = [
          {
            type: 'content',
            path: path('f'),
            ourId: ours.id,
            ourMode: FILE_MODE.REGULAR,
            theirId: THEIRS_ID,
            theirMode: FILE_MODE.REGULAR,
            conflictContent: new TextEncoder().encode(bytes),
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(
          ctx,
          conflicts,
          treeOf([['f', { id: ours.id, mode: FILE_MODE.REGULAR }]]),
        );

        // Assert
        expect([...result]).toEqual(expected);
      });
    });
  });

  describe('Given conflicts that record their own paths', () => {
    describe('When ours holds a link at the path and theirs a file beside it', () => {
      it('Then only the path ours holds is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          {
            type: 'distinct-types',
            path: path('f'),
            ourPath: path('f'),
            theirPath: path('f~side'),
            ourId: LINK_ID,
            ourMode: FILE_MODE.SYMLINK,
            theirId: THEIRS_ID,
            theirMode: FILE_MODE.REGULAR,
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(
          ctx,
          conflicts,
          treeOf([['f', { id: LINK_ID, mode: FILE_MODE.SYMLINK }]]),
        );

        // Assert
        expect([...result]).toEqual(['f']);
      });
    });

    describe('When a rename source is vacated and in neither tree', () => {
      it('Then it is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          {
            type: 'rename-delete',
            path: path('old'),
            baseId: BASE_ID,
            baseMode: FILE_MODE.REGULAR,
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, treeOf([]));

        // Assert
        expect([...result]).toEqual(['old']);
      });
    });

    describe('When a file/directory conflict moved our file aside', () => {
      it('Then neither the directory path nor the moved file is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          {
            type: 'file-directory',
            path: path('d'),
            ourPath: path('d~HEAD'),
            theirPath: path('d/x'),
            ourId: OURS_ID,
            ourMode: FILE_MODE.REGULAR,
            theirId: THEIRS_ID,
            theirMode: FILE_MODE.REGULAR,
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, treeOf([['d', OUR_FILE]]));

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given a file whose id our tree contradicts', () => {
    describe('When our tree lacks the path or holds another blob', () => {
      it.each([
        { title: 'lacks the path', ours: treeOf([]) },
        {
          title: 'holds another blob',
          ours: treeOf([['f', { id: THEIRS_ID, mode: FILE_MODE.REGULAR }]]),
        },
      ])('Then nothing is kept when our tree $title', async ({ ours }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          { type: 'modify-delete', path: path('f'), ourId: OURS_ID, ourMode: FILE_MODE.REGULAR },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, ours);

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given no conflict', () => {
    describe('When the predicate runs', () => {
      it('Then nothing is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act
        const result = await sut(ctx, [], treeOf([['f', OUR_FILE]]));

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });
});

type SeededContext = Awaited<ReturnType<typeof buildSeededContext>>;

const SKIP_WORKTREE = { ...STAGE0_FLAGS, skipWorktree: true };
const OUTSIDE = (): boolean => false;
const INSIDE = (): boolean => true;

const entryOf = (name: string, flags: IndexEntry['flags']): IndexEntry => ({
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
  id: OURS_ID,
  flags,
  path: path(name),
});

const indexOf =
  (...entries: ReadonlyArray<IndexEntry>) =>
  async (): Promise<GitIndex> => ({
    version: 2,
    entries,
    extensions: [],
    trailerSha: new Uint8Array(),
  });

const keptConflict = (name: string): MergeConflict =>
  ({
    type: 'modify-delete',
    path: path(name),
    ourId: OURS_ID,
    ourMode: FILE_MODE.REGULAR,
  }) as MergeConflict;

const absoluteOf = (ctx: SeededContext, name: string): string =>
  `${requireWorkTree(ctx, 'test')}/${name}`;

const writeWork = async (ctx: SeededContext, name: string): Promise<void> => {
  await ctx.fs.write(absoluteOf(ctx, name), new TextEncoder().encode('edited\n'));
};

describe('pathsLeftAlone', () => {
  const sut = pathsLeftAlone;

  describe('Given a kept skip-worktree file with no sparse checkout', () => {
    describe('When the stop picks what it leaves alone', () => {
      it.each([
        { title: 'absent', seed: async () => undefined },
        { title: 'present', seed: (ctx: SeededContext) => writeWork(ctx, 'd/f') },
        {
          title: 'replaced by a directory holding a file',
          seed: (ctx: SeededContext) => writeWork(ctx, 'd/f/x'),
        },
      ])('Then one $title is checked out', async ({ seed }) => {
        // Arrange
        const ctx = await buildSeededContext();
        await seed(ctx);

        // Act
        const result = await sut(ctx, {
          conflicts: [keptConflict('d/f')],
          kept: new Set([path('d/f')]),
          index: indexOf(entryOf('d/f', SKIP_WORKTREE)),
          sparse: undefined,
        });

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given a kept skip-worktree file under sparse checkout', () => {
    const atDf = async (
      ctx: SeededContext,
      sparse: () => boolean,
      flags: IndexEntry['flags'] = SKIP_WORKTREE,
    ): Promise<ReadonlyArray<FilePath>> => [
      ...(await sut(ctx, {
        conflicts: [keptConflict('d/f')],
        kept: new Set([path('d/f')]),
        index: indexOf(entryOf('d/f', flags)),
        sparse,
      })),
    ];

    describe('When the patterns hide it', () => {
      it('Then a present one is checked out', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f');

        // Act
        const result = await atDf(ctx, OUTSIDE);

        // Assert
        expect(result).toEqual([]);
      });

      it('Then a present one the index marks as checked out is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f');

        // Act
        const result = await atDf(ctx, OUTSIDE, STAGE0_FLAGS);

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then one replaced by a directory holding a file is checked out', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f/x');

        // Act
        const result = await atDf(ctx, OUTSIDE);

        // Assert
        expect(result).toEqual([]);
      });

      it('Then a file standing at its parent directory is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd');

        // Act
        const result = await atDf(ctx, OUTSIDE);

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then a link standing at its parent directory does not stop the checkout', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'elsewhere/f/x');
        await ctx.fs.symlink('elsewhere', absoluteOf(ctx, 'd'));

        // Act
        const result = await atDf(ctx, OUTSIDE);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When the patterns select it', () => {
      it('Then an absent one is checked out', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual([]);
      });

      it('Then a present one is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f');

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then one replaced by an empty directory is checked out', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.mkdir(absoluteOf(ctx, 'd/f'));

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual([]);
      });

      it('Then one replaced by a directory of ignored files is checked out', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.write(absoluteOf(ctx, '.gitignore'), new TextEncoder().encode('*.log\n'));
        await writeWork(ctx, 'd/f/x.log');

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual([]);
      });

      it('Then one replaced by a directory holding an untracked file is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.write(absoluteOf(ctx, '.gitignore'), new TextEncoder().encode('*.log\n'));
        await writeWork(ctx, 'd/f/x.log');
        await writeWork(ctx, 'd/f/y');

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then a present one the ignore rules match is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.write(absoluteOf(ctx, '.gitignore'), new TextEncoder().encode('f\n'));
        await writeWork(ctx, 'd/f');

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then an ignored file standing at its parent directory is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.write(absoluteOf(ctx, '.gitignore'), new TextEncoder().encode('d\n'));
        await writeWork(ctx, 'd');

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then a link standing at its parent directory is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('nowhere', absoluteOf(ctx, 'd'));

        // Act
        const result = await atDf(ctx, INSIDE);

        // Assert
        expect(result).toEqual(['d/f']);
      });
    });
  });

  describe('Given a kept path the work tree cannot name', () => {
    describe('When its entry is skip-worktree', () => {
      it('Then it is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const lossy = {
          ...entryOf('d/\uFFFD', SKIP_WORKTREE),
          pathBytes: new Uint8Array([0x64, 0x2f, 0xff]),
        };
        const name = escapedPathOf(lossy);

        // Act
        const result = await sut(ctx, {
          conflicts: [keptConflict(name)],
          kept: new Set([name]),
          index: indexOf(lossy),
          sparse: undefined,
        });

        // Assert
        expect([...result]).toEqual([name]);
      });
    });
  });

  describe('Given a kept path at which the merge leaves no file', () => {
    describe('When the index holds a skip-worktree entry there', () => {
      it('Then it is left alone', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act
        const result = await sut(ctx, {
          conflicts: [keptConflict('elsewhere')],
          kept: new Set([path('d/f')]),
          index: indexOf(entryOf('d/f', SKIP_WORKTREE)),
          sparse: undefined,
        });

        // Assert
        expect([...result]).toEqual(['d/f']);
      });
    });
  });

  describe('Given a conflict that changes a path under sparse checkout', () => {
    const changedAt = async (
      sparse: () => boolean,
      ...entries: ReadonlyArray<IndexEntry>
    ): Promise<ReadonlyArray<FilePath>> => [
      ...(await sut(await buildSeededContext(), {
        conflicts: [keptConflict('d/f')],
        kept: new Set(),
        index: indexOf(...entries),
        sparse,
      })),
    ];

    describe('When the patterns hide it', () => {
      it('Then one the index marks as checked out is left alone', async () => {
        // Arrange & Act
        const result = await changedAt(OUTSIDE, entryOf('d/f', STAGE0_FLAGS));

        // Assert
        expect(result).toEqual(['d/f']);
      });

      it('Then one the index marks as skip-worktree is written', async () => {
        // Arrange & Act
        const result = await changedAt(OUTSIDE, entryOf('d/f', SKIP_WORKTREE));

        // Assert
        expect(result).toEqual([]);
      });

      it('Then one the index does not hold is written, whatever it holds beside it', async () => {
        // Arrange & Act
        const result = await changedAt(OUTSIDE, entryOf('d/g', STAGE0_FLAGS));

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When the patterns select it', () => {
      it('Then it is written', async () => {
        // Arrange & Act
        const result = await changedAt(INSIDE, entryOf('d/f', STAGE0_FLAGS));

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given no kept path and no sparse checkout', () => {
    describe('When the stop picks what it leaves alone', () => {
      it('Then nothing is, and the index is not read', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act
        const result = await sut(ctx, {
          conflicts: [keptConflict('d/f')],
          kept: new Set(),
          index: () => Promise.reject(new Error('the index was read')),
          sparse: undefined,
        });

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });
});

describe('removeHiddenDirectories', () => {
  const sut = removeHiddenDirectories;

  describe('Given a directory standing at a conflicted skip-worktree path', () => {
    describe('When the stop writes that path', () => {
      it('Then the directory goes with the files and directories it holds', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f/x');
        await writeWork(ctx, 'd/f/y/z');
        await writeWork(ctx, 'd/g');

        // Act
        await sut(ctx, {
          conflicts: [keptConflict('d/f')],
          leftAlone: new Set(),
          index: indexOf(entryOf('d/f', SKIP_WORKTREE)),
        });

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, 'd/f'))).toBe(false);
        expect(await ctx.fs.exists(absoluteOf(ctx, 'd/g'))).toBe(true);
      });

      it('Then a link inside the directory goes and what it points at stays', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'elsewhere/keep');
        await writeWork(ctx, 'd/f/x');
        await ctx.fs.symlink('../../elsewhere', absoluteOf(ctx, 'd/f/link'));

        // Act
        await sut(ctx, {
          conflicts: [keptConflict('d/f')],
          leftAlone: new Set(),
          index: indexOf(entryOf('d/f', SKIP_WORKTREE)),
        });

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, 'd/f'))).toBe(false);
        expect(await ctx.fs.exists(absoluteOf(ctx, 'elsewhere/keep'))).toBe(true);
      });
    });
  });

  describe('Given a directory the stop has no claim on', () => {
    const NOTHING: ReadonlySet<FilePath> = new Set();

    describe('When the stop clears the paths it writes', () => {
      it.each([
        {
          title: 'the index marks the path as checked out',
          conflict: keptConflict('d/f'),
          leftAlone: NOTHING,
          flags: STAGE0_FLAGS,
        },
        {
          title: 'the stop leaves the path alone',
          conflict: keptConflict('d/f'),
          leftAlone: new Set([path('d/f')]),
          flags: SKIP_WORKTREE,
        },
        {
          title: 'the merge leaves a gitlink there',
          conflict: { ...keptConflict('d/f'), ourMode: FILE_MODE.GITLINK },
          leftAlone: NOTHING,
          flags: SKIP_WORKTREE,
        },
        {
          title: 'the conflict is at another path',
          conflict: keptConflict('d/g'),
          leftAlone: NOTHING,
          flags: SKIP_WORKTREE,
        },
      ])('Then it stays when $title', async ({ conflict, leftAlone, flags }) => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f/keep');

        // Act
        await sut(ctx, {
          conflicts: [conflict],
          leftAlone,
          index: indexOf(entryOf('d/f', flags)),
        });

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, 'd/f/keep'))).toBe(true);
      });

      it('Then it stays when the work tree cannot name the path', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const lossy = {
          ...entryOf('d/\uFFFD', SKIP_WORKTREE),
          pathBytes: new Uint8Array([0x64, 0x2f, 0xff]),
        };
        const name = escapedPathOf(lossy);
        await writeWork(ctx, `${name}/keep`);

        // Act
        await sut(ctx, {
          conflicts: [keptConflict(name)],
          leftAlone: NOTHING,
          index: indexOf(lossy),
        });

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, `${name}/keep`))).toBe(true);
      });
    });
  });

  describe('Given no directory at a conflicted skip-worktree path', () => {
    const clearAtDf = (ctx: SeededContext): Promise<void> =>
      sut(ctx, {
        conflicts: [keptConflict('d/f')],
        leftAlone: new Set(),
        index: indexOf(entryOf('d/f', SKIP_WORKTREE)),
      });

    describe('When the stop clears the paths it writes', () => {
      it('Then a file there stays', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'd/f');

        // Act
        await clearAtDf(ctx);

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, 'd/f'))).toBe(true);
      });

      it('Then a link to a directory there stays, with what it points at', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'elsewhere/keep');
        await ctx.fs.mkdir(absoluteOf(ctx, 'd'));
        await ctx.fs.symlink('../elsewhere', absoluteOf(ctx, 'd/f'));

        // Act
        await clearAtDf(ctx);

        // Assert
        expect((await ctx.fs.lstat(absoluteOf(ctx, 'd/f'))).isSymbolicLink).toBe(true);
        expect(await ctx.fs.exists(absoluteOf(ctx, 'elsewhere/keep'))).toBe(true);
      });

      it('Then an absent path stays absent', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act
        await clearAtDf(ctx);

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, 'd/f'))).toBe(false);
      });
    });
  });

  describe('Given a directory beyond a link at a leading directory', () => {
    describe('When the stop writes the path that leads there', () => {
      it('Then the link and the files behind it stay', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeWork(ctx, 'elsewhere/f/keep');
        await ctx.fs.symlink('elsewhere', absoluteOf(ctx, 'd'));

        // Act
        await sut(ctx, {
          conflicts: [keptConflict('d/f')],
          leftAlone: new Set(),
          index: indexOf(entryOf('d/f', SKIP_WORKTREE)),
        });

        // Assert
        expect(await ctx.fs.exists(absoluteOf(ctx, 'elsewhere/f/keep'))).toBe(true);
        expect((await ctx.fs.lstat(absoluteOf(ctx, 'd'))).isSymbolicLink).toBe(true);
      });
    });
  });
});
