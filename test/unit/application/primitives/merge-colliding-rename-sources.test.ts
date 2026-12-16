import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { mergeCollidingRenameSources } from '../../../../src/application/primitives/merge-colliding-rename-sources.js';
import { readBlob } from '../../../../src/application/primitives/read-blob.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { FlatTree } from '../../../../src/domain/diff/flat-tree.js';
import type {
  ContentMergeContext,
  ContentMerger,
  MergeRenames,
} from '../../../../src/domain/merge/index.js';
import {
  FILE_MODE,
  type FileMode,
  type FilePath,
  type ObjectId,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const blob = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, { type: 'blob', content: encode(content), id: '' as ObjectId });

const flat = (pairs: ReadonlyArray<readonly [string, ObjectId]>): FlatTree => ({
  entries: new Map(
    pairs.map(([path, id]) => [path as FilePath, { id, mode: FILE_MODE.REGULAR }] as const),
  ),
});

const RENAMES: MergeRenames = {
  ours: [],
  theirs: [{ oldPath: 'big' as FilePath, newPath: 'big2' as FilePath }],
};

/** theirs renames and edits `big`; ours edits `big` and adds `big2` — ort's rename/add. */
const renameAdd = async (ctx: Context) => {
  const [original, edited, renamed, added] = await Promise.all([
    blob(ctx, 'base\n'),
    blob(ctx, 'ours\n'),
    blob(ctx, 'theirs\n'),
    blob(ctx, 'added\n'),
  ]);
  return {
    base: flat([['big', original]]),
    ours: flat([
      ['big', edited],
      ['big2', added],
    ]),
    theirs: flat([['big2', renamed]]),
    ids: { original, edited, renamed },
  };
};

const merging = (
  result: Awaited<ReturnType<ContentMerger>>,
): { merger: ContentMerger; seen: ContentMergeContext[] } => {
  const seen: ContentMergeContext[] = [];
  return {
    seen,
    merger: (mergeCtx) => {
      seen.push(mergeCtx);
      return result;
    },
  };
};

const mergedText = async (ctx: Context, renames: MergeRenames): Promise<string> => {
  const merged = renames.theirs[0]?.mergedSource;
  if (merged === undefined) return '<none>';
  return new TextDecoder().decode((await readBlob(ctx, merged.id)).content);
};

describe('mergeCollidingRenameSources', () => {
  describe('Given a renamed source both sides changed whose destination the other side added', () => {
    describe('When its source merges cleanly', () => {
      it('Then the rename carries the stored merge result with the three-way mode', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs, ids } = await renameAdd(ctx);
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        const unrelated = { oldPath: 'y' as FilePath, newPath: 'z' as FilePath };

        // Act
        const result = await sut(
          ctx,
          { base, ours, theirs },
          { ...RENAMES, ours: [unrelated] },
          merger,
        );

        // Assert
        expect(await mergedText(ctx, result)).toBe('merged\n');
        expect(result.theirs[0]?.mergedSource?.mode).toBe(FILE_MODE.REGULAR);
        expect(result.theirs[0]?.newPath).toBe('big2');
        expect(result.ours[0]).toBe(unrelated);
        expect(seen.map((m) => [m.path, m.baseId, m.ourId, m.theirId])).toEqual([
          ['big', ids.original, ids.edited, ids.renamed],
        ]);
      });
    });

    describe('When directory renames are asked for', () => {
      it('Then the renames still ask for them', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const trees = await renameAdd(ctx);
        const { merger } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, trees, { ...RENAMES, directoryRenames: 'conflict' }, merger);

        // Assert
        expect(result.directoryRenames).toBe('conflict');
      });
    });

    describe('When its source merge conflicts', () => {
      it('Then the rename carries the marked result', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs } = await renameAdd(ctx);
        const { merger } = merging({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: encode('<<<<<<<\n'),
        });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, RENAMES, merger);

        // Assert
        expect(await mergedText(ctx, result)).toBe('<<<<<<<\n');
      });
    });
  });

  describe('Given renames with no colliding source', () => {
    describe('When the sources are merged', () => {
      it('Then the renames come back as they were without a content merge', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, theirs, ids } = await renameAdd(ctx);
        const ours = flat([['big', ids.original]]);
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, RENAMES, merger);

        // Assert
        expect(result).toBe(RENAMES);
        expect(seen).toEqual([]);
      });
    });
  });
});

const SOURCE = 'b' as FilePath;
const SPLIT: MergeRenames = {
  ours: [{ oldPath: SOURCE, newPath: 'm' as FilePath }],
  theirs: [{ oldPath: SOURCE, newPath: 'n' as FilePath }],
};

const placed = (id: ObjectId, mode: FileMode = FILE_MODE.REGULAR) => ({ id, mode });

/** b is split into m and n, ours already holds n: the other side's destination is taken. */
const takenSplit = async (ctx: Context, ourMode: FileMode = FILE_MODE.REGULAR) => {
  const [original, edited, taken, renamed] = await Promise.all([
    blob(ctx, 'base\n'),
    blob(ctx, 'ours\n'),
    blob(ctx, 'added\n'),
    blob(ctx, 'theirs\n'),
  ]);
  return {
    base: flat([[SOURCE, original]]),
    ours: {
      entries: new Map([
        ['m' as FilePath, placed(edited, ourMode)],
        ['n' as FilePath, placed(taken)],
      ]),
    },
    theirs: flat([['n', renamed]]),
    ids: { original, edited, renamed },
  };
};

const storedText = async (ctx: Context, id: ObjectId | undefined): Promise<string> =>
  id === undefined ? '<none>' : new TextDecoder().decode((await readBlob(ctx, id)).content);

describe('mergeCollidingRenameSources — a split rename whose new path is taken', () => {
  describe('Given a split whose source merges cleanly', () => {
    describe('When its source is merged', () => {
      it('Then both renames carry one stored blob and the merge reads each side at its new path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs, ids } = await takenSplit(ctx);
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        const [mine, other] = [result.ours[0]?.mergedSource, result.theirs[0]?.mergedSource];
        expect(await storedText(ctx, mine?.id)).toBe('merged\n');
        expect(other).toEqual(mine);
        expect(mine?.mode).toBe(FILE_MODE.REGULAR);
        expect(seen.map((m) => [m.path, m.baseId, m.ourId, m.theirId, m.sidePaths])).toEqual([
          [SOURCE, ids.original, ids.edited, ids.renamed, { base: SOURCE, ours: 'm', theirs: 'n' }],
        ]);
      });
    });

    describe('When its source merge conflicts', () => {
      it('Then both renames carry the marked bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs } = await takenSplit(ctx);
        const { merger } = merging({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: encode('<<<<<<<\n'),
        });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        expect(await storedText(ctx, result.ours[0]?.mergedSource?.id)).toBe('<<<<<<<\n');
        expect(await storedText(ctx, result.theirs[0]?.mergedSource?.id)).toBe('<<<<<<<\n');
      });
    });
  });

  describe('Given a split whose source only one side changed', () => {
    describe('When its source is merged', () => {
      it('Then that side’s id is carried and the merger is not called', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, theirs, ids } = await takenSplit(ctx);
        const ours = {
          entries: new Map([
            ['m' as FilePath, placed(ids.original)],
            ['n' as FilePath, placed(ids.original)],
          ]),
        };
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        expect(result.ours[0]?.mergedSource?.id).toBe(ids.renamed);
        expect(result.theirs[0]?.mergedSource?.id).toBe(ids.renamed);
        expect(seen).toEqual([]);
      });
    });
  });

  describe('Given a split whose ours half is executable', () => {
    describe('When its source is merged', () => {
      it('Then the carried entry is executable', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs } = await takenSplit(ctx, FILE_MODE.EXECUTABLE);
        const { merger } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        expect(result.ours[0]?.mergedSource?.mode).toBe(FILE_MODE.EXECUTABLE);
        expect(result.theirs[0]?.mergedSource?.mode).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given a split whose source merges clean to ours, at ours’ mode', () => {
    describe('When its source is merged', () => {
      it('Then both renames carry ours', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs, ids } = await takenSplit(ctx);
        const { merger } = merging({ status: 'clean', bytes: encode('ours\n'), id: ids.edited });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        expect(await storedText(ctx, result.ours[0]?.mergedSource?.id)).toBe('ours\n');
        expect(await storedText(ctx, result.theirs[0]?.mergedSource?.id)).toBe('ours\n');
      });
    });
  });

  describe('Given a split whose binary source keeps ours at ours’ mode', () => {
    describe('When its source is merged', () => {
      it('Then the renames come back as they were', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs, ids } = await takenSplit(ctx);
        const { merger } = merging({
          status: 'conflict',
          conflictType: 'binary',
          markedBytes: encode('ours\n'),
          id: ids.edited,
        });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        expect(result).toEqual(SPLIT);
        expect(result.ours[0]?.mergedSource).toBeUndefined();
      });
    });
  });

  describe('Given a split whose binary source keeps ours while theirs made it executable', () => {
    describe('When its source is merged', () => {
      it('Then the bytes are carried at the three-way mode', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, ids } = await takenSplit(ctx);
        const theirs = {
          entries: new Map([['n' as FilePath, placed(ids.renamed, FILE_MODE.EXECUTABLE)]]),
        };
        const { merger } = merging({
          status: 'conflict',
          conflictType: 'binary',
          markedBytes: encode('ours\n'),
          id: ids.edited,
        });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours, theirs }, SPLIT, merger);

        // Assert
        expect(await storedText(ctx, result.ours[0]?.mergedSource?.id)).toBe('ours\n');
        expect(result.ours[0]?.mergedSource?.mode).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given a split and no base tree', () => {
    describe('When its source is merged', () => {
      it('Then the renames come back as they were', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { ours, theirs } = await takenSplit(ctx);
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base: undefined, ours, theirs }, SPLIT, merger);

        // Assert
        expect(result).toBe(SPLIT);
        expect(seen).toEqual([]);
      });
    });
  });
});

describe('mergeCollidingRenameSources — a destination taken once a directory rename moved it', () => {
  const FROM = 'b' as FilePath;
  const IN_OLD = 'd/n' as FilePath;
  const IN_NEW = 'e/n' as FilePath;
  const FREE = 'm' as FilePath;

  /** theirs renames b into d, which ours renamed to e, where ours added its own n. */
  const movedOnto = async (ctx: Context) => {
    const [original, edited, renamed, added, rest] = await Promise.all([
      blob(ctx, 'base\n'),
      blob(ctx, 'ours\n'),
      blob(ctx, 'theirs\n'),
      blob(ctx, 'added\n'),
      blob(ctx, 'rest\n'),
    ]);
    return {
      base: flat([
        [FROM, original],
        ['d/1', rest],
      ]),
      ours: (held: FilePath) =>
        flat([
          [held, edited],
          ['e/1', rest],
          [IN_NEW, added],
        ]),
      theirs: flat([
        [IN_OLD, renamed],
        ['d/1', rest],
      ]),
    };
  };
  const DIRECTORY_MOVE = { oldPath: 'd/1' as FilePath, newPath: 'e/1' as FilePath };
  const THEIRS = [{ oldPath: FROM, newPath: IN_OLD }];

  describe('Given ours edits the source', () => {
    describe('When directory renames apply', () => {
      it('Then the rename, still at its own path, carries the merge labelled with the moved one', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs } = await movedOnto(ctx);
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(
          ctx,
          { base, ours: ours(FROM), theirs },
          { ours: [DIRECTORY_MOVE], theirs: THEIRS, directoryRenames: 'apply' },
          merger,
        );

        // Assert
        expect(await storedText(ctx, result.theirs[0]?.mergedSource?.id)).toBe('merged\n');
        expect(result.theirs[0]?.newPath).toBe(IN_OLD);
        expect(result.ours).toEqual([DIRECTORY_MOVE]);
        expect(seen.map((m) => m.sidePaths)).toEqual([{ base: FROM, ours: FROM, theirs: IN_NEW }]);
      });
    });

    describe('When directory renames are off', () => {
      it('Then no source is merged', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs } = await movedOnto(ctx);
        const { merger, seen } = merging({ status: 'clean', bytes: encode('merged\n') });
        const renames: MergeRenames = { ours: [DIRECTORY_MOVE], theirs: THEIRS };
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(ctx, { base, ours: ours(FROM), theirs }, renames, merger);

        // Assert
        expect(result).toBe(renames);
        expect(seen).toEqual([]);
      });
    });
  });

  describe('Given ours renames the source elsewhere', () => {
    describe('When directory renames apply', () => {
      it('Then both renames carry the merge', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { base, ours, theirs } = await movedOnto(ctx);
        const { merger } = merging({ status: 'clean', bytes: encode('merged\n') });
        const sut = mergeCollidingRenameSources;

        // Act
        const result = await sut(
          ctx,
          { base, ours: ours(FREE), theirs },
          {
            ours: [{ oldPath: FROM, newPath: FREE }, DIRECTORY_MOVE],
            theirs: THEIRS,
            directoryRenames: 'apply',
          },
          merger,
        );

        // Assert
        expect(await storedText(ctx, result.ours[0]?.mergedSource?.id)).toBe('merged\n');
        expect(await storedText(ctx, result.theirs[0]?.mergedSource?.id)).toBe('merged\n');
      });
    });
  });
});
