import { describe, expect, it } from 'vitest';
import type { FlatTree, FlatTreeEntry } from '../../../../src/domain/diff/flat-tree.js';
import {
  applyMergeRenames,
  canNeedSourceMerge,
  collidingSourceMerges,
  type MergeRenames,
  NO_MERGE_RENAMES,
  takenSplits,
} from '../../../../src/domain/merge/merge-renames.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const ID_BASE = 'a'.repeat(40) as ObjectId;
const ID_EDIT = 'b'.repeat(40) as ObjectId;
const ID_OTHER = 'c'.repeat(40) as ObjectId;
const ID_MERGED = 'd'.repeat(40) as ObjectId;
const ID_ADDED = 'e'.repeat(40) as ObjectId;

const entry = (id: ObjectId): FlatTreeEntry => ({ id, mode: FILE_MODE.REGULAR });

const tree = (pairs: ReadonlyArray<readonly [string, ObjectId]>): FlatTree => ({
  entries: new Map(pairs.map(([path, id]) => [path as FilePath, entry(id)] as const)),
});

const OLD = 'old' as FilePath;
const NEW = 'new' as FilePath;
const RENAME = [{ oldPath: OLD, newPath: NEW }];

const listed = (flat: FlatTree | undefined): ReadonlyArray<readonly [FilePath, FlatTreeEntry]> => [
  ...(flat?.entries ?? []),
];

describe('applyMergeRenames', () => {
  describe('Given no renames', () => {
    describe('When the renames are applied', () => {
      it('Then the trees come back untouched with nothing vacated', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[OLD, ID_EDIT]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, ours, NO_MERGE_RENAMES);

        // Assert
        expect(result.base).toBe(base);
        expect(result.ours).toBe(ours);
        expect(result.theirs).toBe(ours);
        expect(result.vacated.size).toBe(0);
        expect(result.sidePaths.size).toBe(0);
      });

      it('Then no path is marked as a conflict', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, base, base, NO_MERGE_RENAMES);

        // Assert
        expect(result.pathConflicts.size).toBe(0);
      });
    });
  });

  describe('Given theirs renames a path ours modified', () => {
    describe('When the renames are applied', () => {
      it('Then the base and our edit move to the new path, recording each side path', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[OLD, ID_EDIT]]);
        const theirs = tree([[NEW, ID_BASE]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.base)).toEqual([[NEW, entry(ID_BASE)]]);
        expect(listed(result.ours)).toEqual([[NEW, entry(ID_EDIT)]]);
        expect(listed(result.theirs)).toEqual([[NEW, entry(ID_BASE)]]);
        expect([...result.vacated]).toEqual([OLD]);
        expect(result.sidePaths.get(NEW)).toEqual({ base: OLD, ours: OLD, theirs: NEW });
        expect(listed(base)).toEqual([[OLD, entry(ID_BASE)]]);
      });
    });
  });

  describe('Given ours renames a path theirs modified', () => {
    describe('When the renames are applied', () => {
      it('Then the base and their edit move to the new path, recording each side path', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_BASE]]);
        const theirs = tree([[OLD, ID_EDIT]]);
        const renames: MergeRenames = { ours: RENAME, theirs: [] };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.base)).toEqual([[NEW, entry(ID_BASE)]]);
        expect(listed(result.ours)).toEqual([[NEW, entry(ID_BASE)]]);
        expect(listed(result.theirs)).toEqual([[NEW, entry(ID_EDIT)]]);
        expect([...result.vacated]).toEqual([OLD]);
        expect(result.sidePaths.get(NEW)).toEqual({ base: OLD, ours: NEW, theirs: OLD });
      });
    });
  });

  describe('Given a rename whose source the other side deleted', () => {
    describe('When the renames are applied', () => {
      it('Then the base moves to the new path and a rename/delete conflict is forced there', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([]);
        const theirs = tree([[NEW, ID_EDIT]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.base)).toEqual([[NEW, entry(ID_BASE)]]);
        expect([...result.vacated]).toEqual([OLD]);
        expect([...result.forced]).toEqual([
          [
            NEW,
            {
              type: 'rename-delete',
              path: NEW,
              baseId: ID_BASE,
              baseMode: FILE_MODE.REGULAR,
              theirId: ID_EDIT,
              theirMode: FILE_MODE.REGULAR,
            },
          ],
        ]);
      });
    });
  });

  describe('Given ours renames a source theirs deleted', () => {
    describe('When the renames are applied', () => {
      it('Then the rename/delete conflict carries our side', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, tree([[NEW, ID_BASE]]), tree([]), { ours: RENAME, theirs: [] });

        // Assert
        expect(result.forced.get(NEW)).toEqual({
          type: 'rename-delete',
          path: NEW,
          baseId: ID_BASE,
          baseMode: FILE_MODE.REGULAR,
          ourId: ID_BASE,
          ourMode: FILE_MODE.REGULAR,
        });
      });
    });
  });

  describe('Given a rename whose destination the other side also added', () => {
    describe('When the renames are applied', () => {
      it("Then the other side's edit of the source replaces the unchanged rename for an add/add", () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_OTHER],
          [OLD, ID_EDIT],
        ]);
        const theirs = tree([[NEW, ID_BASE]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.base)).toEqual([]);
        expect(listed(result.ours)).toEqual([[NEW, entry(ID_OTHER)]]);
        expect(listed(result.theirs)).toEqual([[NEW, entry(ID_EDIT)]]);
        expect([...result.vacated]).toEqual([OLD]);
      });
    });
  });

  describe('Given a renamed-and-edited destination the other side also added', () => {
    describe('When the renames are applied', () => {
      it('Then the edited rename joins the add/add as it is', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_OTHER],
          [OLD, ID_BASE],
        ]);
        const theirs = tree([[NEW, ID_EDIT]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(listed(result.theirs)).toEqual([[NEW, entry(ID_EDIT)]]);
        expect([...result.vacated]).toEqual([OLD]);
      });
    });
  });

  describe('Given an edited rename onto a path the other side added over its own edit', () => {
    describe('When the renames are applied', () => {
      it('Then the rename is left untouched', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_OTHER],
          [OLD, ID_EDIT],
        ]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(listed(result.base)).toEqual([[OLD, entry(ID_BASE)]]);
        expect(result.vacated.size).toBe(0);
      });
    });
  });

  describe('Given an edited rename onto an addition whose source the caller content-merged', () => {
    describe('When the renames are applied', () => {
      it('Then the merged source replaces the rename for the add/add and the source is vacated', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_ADDED],
          [OLD, ID_EDIT],
        ]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const renames: MergeRenames = {
          ours: [],
          theirs: [{ oldPath: OLD, newPath: NEW, mergedSource: entry(ID_MERGED) }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.base)).toEqual([]);
        expect(listed(result.ours)).toEqual([[NEW, entry(ID_ADDED)]]);
        expect(listed(result.theirs)).toEqual([[NEW, entry(ID_MERGED)]]);
        expect([...result.vacated]).toEqual([OLD]);
      });
    });
  });

  describe('Given both sides rename the same source to different paths', () => {
    describe('When the renames are applied', () => {
      it('Then a rename/rename conflict is forced on the source and both destinations', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_EDIT]]);
        const theirs = tree([['other' as FilePath, ID_OTHER]]);
        const renames: MergeRenames = {
          ours: RENAME,
          theirs: [{ oldPath: OLD, newPath: 'other' as FilePath }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        const regular = FILE_MODE.REGULAR;
        expect([...result.forced]).toEqual([
          [OLD, { type: 'rename-rename', path: OLD, baseId: ID_BASE, baseMode: regular }],
          [NEW, { type: 'rename-rename', path: NEW, ourId: ID_EDIT, ourMode: regular }],
          [
            'other',
            { type: 'rename-rename', path: 'other', theirId: ID_OTHER, theirMode: regular },
          ],
        ]);
        expect(result.vacated.size).toBe(0);
        expect(result.splitRenames).toEqual([
          {
            base: entry(ID_BASE),
            paths: { base: OLD, ours: NEW, theirs: 'other' },
            ours: entry(ID_EDIT),
            theirs: entry(ID_OTHER),
          },
        ]);
      });

      it('Then no path is marked as a conflict while both destinations are free', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_EDIT]]);
        const theirs = tree([['other' as FilePath, ID_OTHER]]);
        const renames: MergeRenames = {
          ours: RENAME,
          theirs: [{ oldPath: OLD, newPath: 'other' as FilePath }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result.pathConflicts.size).toBe(0);
      });
    });
  });

  describe('Given both sides rename one source apart and theirs also adds at our destination', () => {
    describe('When the renames are applied', () => {
      it('Then no split is recorded for a content merge', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_EDIT]]);
        const theirs = tree([
          ['other', ID_OTHER],
          [NEW, ID_ADDED],
        ]);
        const renames: MergeRenames = {
          ours: RENAME,
          theirs: [{ oldPath: OLD, newPath: 'other' as FilePath }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result.splitRenames).toEqual([]);
      });

      it('Then our destination is marked as a rename/rename conflict', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_EDIT]]);
        const theirs = tree([
          ['other', ID_OTHER],
          [NEW, ID_ADDED],
        ]);
        const renames: MergeRenames = {
          ours: RENAME,
          theirs: [{ oldPath: OLD, newPath: 'other' as FilePath }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect([...result.pathConflicts]).toEqual([[NEW, 'rename-rename']]);
      });
    });
  });

  describe('Given both sides rename one source apart and ours also adds at their destination', () => {
    describe('When the renames are applied', () => {
      it('Then their destination is left to merge as an add/add, the rest forced', () => {
        // Arrange
        const ID_ADDED = 'd'.repeat(40) as ObjectId;
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_EDIT],
          ['other', ID_ADDED],
        ]);
        const theirs = tree([['other' as FilePath, ID_OTHER]]);
        const renames: MergeRenames = {
          ours: RENAME,
          theirs: [{ oldPath: OLD, newPath: 'other' as FilePath }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect([...result.forced.keys()]).toEqual([OLD, NEW]);
        expect(result.ours?.entries.get('other' as FilePath)?.id).toBe(ID_ADDED);
        expect(result.theirs?.entries.get('other' as FilePath)?.id).toBe(ID_OTHER);
        expect(result.splitRenames).toEqual([]);
      });

      it('Then their destination is marked as a rename/rename conflict', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_EDIT],
          ['other', ID_ADDED],
        ]);
        const theirs = tree([['other' as FilePath, ID_OTHER]]);
        const renames: MergeRenames = {
          ours: RENAME,
          theirs: [{ oldPath: OLD, newPath: 'other' as FilePath }],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect([...result.pathConflicts]).toEqual([['other' as FilePath, 'rename-rename']]);
      });
    });
  });

  describe('Given both sides rename the same source to the same path', () => {
    describe('When the renames are applied', () => {
      it('Then only the base moves, for a three-way merge at the new path', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_EDIT]]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: RENAME });

        // Assert
        expect(listed(result.base)).toEqual([[NEW, entry(ID_BASE)]]);
        expect(listed(result.ours)).toEqual([[NEW, entry(ID_EDIT)]]);
        expect(listed(result.theirs)).toEqual([[NEW, entry(ID_OTHER)]]);
        expect([...result.vacated]).toEqual([OLD]);
        expect(result.sidePaths.get(NEW)).toEqual({ base: NEW, ours: NEW, theirs: NEW });
        expect(result.forced.size).toBe(0);
      });
    });
  });

  describe('Given no merge base', () => {
    describe('When the renames are applied', () => {
      it('Then nothing moves', () => {
        // Arrange
        const ours = tree([[OLD, ID_EDIT]]);
        const theirs = tree([[NEW, ID_BASE]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(undefined, ours, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(result.base).toBeUndefined();
        expect(result.ours).toBe(ours);
        expect(result.vacated.size).toBe(0);
      });
    });
  });
});

describe('applyMergeRenames — absent inputs', () => {
  describe('Given theirs renames and our tree is absent', () => {
    describe('When the renames are applied', () => {
      it('Then our side stays absent', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const theirs = tree([[NEW, ID_BASE]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, undefined, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(result.ours).toBeUndefined();
      });
    });
  });

  describe('Given ours renames a source missing from the base', () => {
    describe('When the renames are applied', () => {
      it('Then nothing moves', () => {
        // Arrange
        const base = tree([['elsewhere' as FilePath, ID_BASE]]);
        const theirs = tree([[OLD, ID_EDIT]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, tree([[NEW, ID_BASE]]), theirs, { ours: RENAME, theirs: [] });

        // Assert
        expect(listed(result.theirs)).toEqual([[OLD, entry(ID_EDIT)]]);
        expect(result.vacated.size).toBe(0);
      });
    });
  });
});

describe('applyMergeRenames — rename onto an addition over a deleted source', () => {
  describe('Given theirs renames a source ours deleted while adding the target', () => {
    describe('When the renames are applied', () => {
      it('Then the rename is left untouched', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_OTHER]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, tree([[NEW, ID_BASE]]), { ours: [], theirs: RENAME });

        // Assert
        expect(listed(result.base)).toEqual([[OLD, entry(ID_BASE)]]);
        expect(result.vacated.size).toBe(0);
      });

      it('Then the target is marked as a rename/delete conflict', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_OTHER]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, tree([[NEW, ID_BASE]]), { ours: [], theirs: RENAME });

        // Assert
        expect([...result.pathConflicts]).toEqual([[NEW, 'rename-delete']]);
      });
    });
  });
});

describe('applyMergeRenames — a rename against a type change', () => {
  const link = (id: ObjectId): FlatTreeEntry => ({ id, mode: FILE_MODE.SYMLINK });
  const gitlink = (id: ObjectId): FlatTreeEntry => ({ id, mode: FILE_MODE.GITLINK });
  const executable = (id: ObjectId): FlatTreeEntry => ({ id, mode: FILE_MODE.EXECUTABLE });
  const holding = (pairs: ReadonlyArray<readonly [FilePath, FlatTreeEntry]>): FlatTree => ({
    entries: new Map(pairs),
  });

  const TYPE_CHANGES = [
    { what: 'a file into a symlink', renamed: entry(ID_BASE), changed: link(ID_OTHER) },
    { what: 'a symlink into a file', renamed: link(ID_BASE), changed: entry(ID_OTHER) },
    { what: 'a file into a gitlink', renamed: entry(ID_BASE), changed: gitlink(ID_OTHER) },
  ];

  describe.each(TYPE_CHANGES)(
    'Given one side renamed a source and the other turned $what',
    (row) => {
      describe.each([
        { destination: 'free', added: [] },
        { destination: 'taken', added: [[NEW, entry(ID_ADDED)] as const] },
      ])('When the renames are applied over a $destination destination', ({ added }) => {
        const base = holding([[OLD, row.renamed]]);
        const renamingTree = holding([[NEW, row.renamed]]);
        const otherTree = holding([[OLD, row.changed], ...added]);

        it('Then only the base moves when ours renames', () => {
          // Arrange
          const sut = applyMergeRenames;

          // Act
          const result = sut(base, renamingTree, otherTree, { ours: RENAME, theirs: [] });

          // Assert
          expect(listed(result.base)).toEqual([[NEW, row.renamed]]);
          expect(listed(result.ours)).toEqual(listed(renamingTree));
          expect(listed(result.theirs)).toEqual(listed(otherTree));
          expect(result.vacated.size).toBe(0);
          expect([...result.sidePaths]).toEqual([[NEW, { base: OLD, ours: NEW, theirs: NEW }]]);
        });

        it('Then only the base moves when theirs renames', () => {
          // Arrange
          const sut = applyMergeRenames;

          // Act
          const result = sut(base, otherTree, renamingTree, { ours: [], theirs: RENAME });

          // Assert
          expect(listed(result.base)).toEqual([[NEW, row.renamed]]);
          expect(listed(result.ours)).toEqual(listed(otherTree));
          expect(listed(result.theirs)).toEqual(listed(renamingTree));
          expect(result.vacated.size).toBe(0);
          expect([...result.sidePaths]).toEqual([[NEW, { base: OLD, ours: NEW, theirs: NEW }]]);
        });
      });
    },
  );

  describe('Given ours renamed a symlink theirs turned into a gitlink', () => {
    describe('When the renames are applied', () => {
      it('Then the gitlink follows the rename, as neither is a file', () => {
        // Arrange
        const base = holding([[OLD, link(ID_BASE)]]);
        const ours = holding([[NEW, link(ID_BASE)]]);
        const theirs = holding([[OLD, gitlink(ID_OTHER)]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: [] });

        // Assert
        expect(listed(result.theirs)).toEqual([[NEW, gitlink(ID_OTHER)]]);
        expect([...result.vacated]).toEqual([OLD]);
      });
    });
  });

  describe('Given ours renamed a file theirs only made executable', () => {
    describe('When the renames are applied', () => {
      it('Then the executable follows the rename', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_BASE]]);
        const theirs = holding([[OLD, executable(ID_BASE)]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: [] });

        // Assert
        expect(listed(result.theirs)).toEqual([[NEW, executable(ID_BASE)]]);
        expect([...result.vacated]).toEqual([OLD]);
      });
    });
  });

  describe('Given ours renamed a symlink theirs deleted', () => {
    describe('When the renames are applied', () => {
      it('Then a rename/delete conflict is forced at the new path', () => {
        // Arrange
        const base = holding([[OLD, link(ID_BASE)]]);
        const ours = holding([[NEW, link(ID_BASE)]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, tree([]), { ours: RENAME, theirs: [] });

        // Assert
        expect(result.forced.get(NEW)?.type).toBe('rename-delete');
        expect(result.sidePaths.size).toBe(0);
      });
    });
  });

  describe('Given each side renamed its own file onto one path, and turned the other side’s into a symlink', () => {
    const FIRST = 'a' as FilePath;
    const LAST = 'b' as FilePath;
    const base = tree([
      [FIRST, ID_BASE],
      [LAST, ID_EDIT],
    ]);
    const movedFirst = holding([
      [LAST, link(ID_OTHER)],
      [NEW, entry(ID_BASE)],
    ]);
    const movedLast = holding([
      [FIRST, link(ID_OTHER)],
      [NEW, entry(ID_EDIT)],
    ]);
    const first = [{ oldPath: FIRST, newPath: NEW }];
    const last = [{ oldPath: LAST, newPath: NEW }];

    describe('When the renames are applied', () => {
      it.each([
        {
          who: 'ours',
          ours: movedLast,
          theirs: movedFirst,
          renames: { ours: last, theirs: first },
        },
        {
          who: 'theirs',
          ours: movedFirst,
          theirs: movedLast,
          renames: { ours: first, theirs: last },
        },
      ])('Then the base there is the last old path’s, which $who renamed', (row) => {
        // Arrange
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, row.ours, row.theirs, row.renames);

        // Assert
        expect(listed(result.base)).toEqual([[NEW, entry(ID_EDIT)]]);
      });
    });
  });

  describe('Given both sides renamed a file alike and theirs left a symlink at the source', () => {
    describe('When the renames are applied', () => {
      it('Then the source is vacated, as for any rename both sides made', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_BASE]]);
        const theirs = holding([
          [NEW, entry(ID_BASE)],
          [OLD, link(ID_OTHER)],
        ]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: RENAME });

        // Assert
        expect([...result.vacated]).toEqual([OLD]);
      });
    });
  });
});

describe('collidingSourceMerges', () => {
  describe('Given theirs renames and edits a source ours edited and whose destination ours added', () => {
    describe('When the source merges are listed', () => {
      it('Then the source is merged at its old path with each side at the path it holds', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_ADDED],
          [OLD, ID_EDIT],
        ]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result).toEqual([
          {
            rename: RENAME[0],
            mode: FILE_MODE.REGULAR,
            merge: {
              path: OLD,
              baseId: ID_BASE,
              ourId: ID_EDIT,
              theirId: ID_OTHER,
              baseMode: FILE_MODE.REGULAR,
              ourMode: FILE_MODE.REGULAR,
              theirMode: FILE_MODE.REGULAR,
              sidePaths: { base: OLD, ours: OLD, theirs: NEW },
              extraMarkerSize: 1,
            },
          },
        ]);
      });
    });
  });

  describe('Given ours renames and edits a source theirs edited and whose destination theirs added', () => {
    describe('When the source merges are listed', () => {
      it('Then our renamed entry is merged as ours and theirs keeps the old path', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_OTHER]]);
        const theirs = {
          entries: new Map([
            [NEW, entry(ID_ADDED)],
            [OLD, { id: ID_EDIT, mode: FILE_MODE.EXECUTABLE }],
          ]),
        };
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: [] });

        // Assert
        expect(result).toEqual([
          {
            rename: RENAME[0],
            mode: FILE_MODE.EXECUTABLE,
            merge: {
              path: OLD,
              baseId: ID_BASE,
              ourId: ID_OTHER,
              theirId: ID_EDIT,
              baseMode: FILE_MODE.REGULAR,
              ourMode: FILE_MODE.REGULAR,
              theirMode: FILE_MODE.EXECUTABLE,
              sidePaths: { base: OLD, ours: NEW, theirs: OLD },
              extraMarkerSize: 1,
            },
          },
        ]);
      });
    });
  });

  describe('Given ours renames a source into an executable while theirs edits it', () => {
    describe('When the source merges are listed', () => {
      it("Then the source's mode is the mode ours changed it to", () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = { entries: new Map([[NEW, { id: ID_OTHER, mode: FILE_MODE.EXECUTABLE }]]) };
        const theirs = tree([
          [NEW, ID_ADDED],
          [OLD, ID_EDIT],
        ]);
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: [] });

        // Assert
        expect(result.map((merge) => merge.mode)).toEqual([FILE_MODE.EXECUTABLE]);
      });
    });
  });

  describe.each([
    ['the rename is unedited', ID_BASE, ID_EDIT, [NEW, ID_ADDED]],
    ['the other side left the source unedited', ID_OTHER, ID_BASE, [NEW, ID_ADDED]],
    ['the other side did not add the destination', ID_OTHER, ID_EDIT, ['elsewhere', ID_ADDED]],
  ] as const)('Given %s', (_label, renamedId, keptId, added) => {
    describe('When the source merges are listed', () => {
      it('Then none is listed', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([added, [OLD, keptId]]);
        const theirs = tree([[NEW, renamedId]]);
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe.each([
    ['both sides rename the source alike', [NEW]],
    ['both sides rename the source apart', ['other' as FilePath]],
  ] as const)('Given %s', (_label, ourTargets) => {
    describe('When the source merges are listed', () => {
      it('Then none is listed', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [ourTargets[0], ID_EDIT],
          [NEW, ID_ADDED],
        ]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const ourRenames = ourTargets.map((newPath) => ({ oldPath: OLD, newPath }));
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, { ours: ourRenames, theirs: RENAME });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a rename whose source the other side deleted while adding its destination', () => {
    describe('When the source merges are listed', () => {
      it('Then none is listed', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_ADDED]]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a rename whose source the base lacks', () => {
    describe('When the source merges are listed', () => {
      it('Then none is listed', () => {
        // Arrange
        const ours = tree([
          [NEW, ID_ADDED],
          [OLD, ID_EDIT],
        ]);
        const theirs = tree([[NEW, ID_OTHER]]);
        const sut = collidingSourceMerges;

        // Act
        const result = sut(tree([]), ours, theirs, { ours: [], theirs: RENAME });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given no base tree', () => {
    describe('When the source merges are listed', () => {
      it('Then none is listed', () => {
        // Arrange
        const sut = collidingSourceMerges;

        // Act
        const result = sut(undefined, tree([]), tree([]), { ours: [], theirs: RENAME });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a rename whose source the other side only made executable, onto its own addition', () => {
    describe('When the renames are applied', () => {
      it('Then the renamed source settles by id and mode and meets the addition', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours: FlatTree = {
          entries: new Map([
            [NEW, entry(ID_ADDED)],
            [OLD, { id: ID_BASE, mode: FILE_MODE.EXECUTABLE }],
          ]),
        };
        const theirs: FlatTree = {
          entries: new Map([[NEW, { id: ID_OTHER, mode: FILE_MODE.EXECUTABLE }]]),
        };
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.theirs)).toEqual([
          [NEW, { id: ID_OTHER, mode: FILE_MODE.EXECUTABLE }],
        ]);
        expect(collidingSourceMerges(base, ours, theirs, renames)).toEqual([]);
      });
    });
  });

  describe('Given both sides changed a source to the same blob and ours added its destination', () => {
    describe('When the source merges are listed', () => {
      it('Then nothing is listed for a content merge', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_ADDED],
          [OLD, ID_EDIT],
        ]);
        const theirs = tree([[NEW, ID_EDIT]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given the other side turned a source into a symlink while the rename edited it', () => {
    describe('When the source merges are listed', () => {
      it('Then none is listed, as the symlink stays at the source', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours: FlatTree = {
          entries: new Map([
            [NEW, entry(ID_ADDED)],
            [OLD, { id: ID_OTHER, mode: FILE_MODE.SYMLINK }],
          ]),
        };
        const theirs = tree([[NEW, ID_EDIT]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given the other side turned a source into a symlink to the bytes the rename wrote', () => {
    describe('When the source merges are listed', () => {
      it('Then none is listed, as the symlink stays at the source', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours: FlatTree = {
          entries: new Map([
            [NEW, entry(ID_ADDED)],
            [OLD, { id: ID_EDIT, mode: FILE_MODE.SYMLINK }],
          ]),
        };
        const theirs = tree([[NEW, ID_EDIT]]);
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = collidingSourceMerges;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a rename that made a source executable, whose content the other side edited, onto its own addition', () => {
    describe('When the renames are applied', () => {
      it('Then the renamed source is the edited content, executable', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([
          [NEW, ID_ADDED],
          [OLD, ID_EDIT],
        ]);
        const theirs: FlatTree = {
          entries: new Map([[NEW, { id: ID_BASE, mode: FILE_MODE.EXECUTABLE }]]),
        };
        const renames: MergeRenames = { ours: [], theirs: RENAME };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(listed(result.theirs)).toEqual([[NEW, { id: ID_EDIT, mode: FILE_MODE.EXECUTABLE }]]);
      });
    });
  });

  describe('Given two sources both sides rename apart, theirs listing them in the other order', () => {
    describe('When the renames are applied', () => {
      it("Then the splits are recorded in ours' order", () => {
        // Arrange
        const base = tree([
          ['a', ID_BASE],
          ['b', ID_EDIT],
        ]);
        const ours = tree([
          ['a1', ID_BASE],
          ['b1', ID_EDIT],
        ]);
        const theirs = tree([
          ['a2', ID_BASE],
          ['b2', ID_EDIT],
        ]);
        const path = (name: string) => name as FilePath;
        const renames: MergeRenames = {
          ours: [
            { oldPath: path('a'), newPath: path('a1') },
            { oldPath: path('b'), newPath: path('b1') },
          ],
          theirs: [
            { oldPath: path('b'), newPath: path('b2') },
            { oldPath: path('a'), newPath: path('a2') },
          ],
        };
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result.splitRenames.map((split) => split.paths)).toEqual([
          { base: 'a', ours: 'a1', theirs: 'a2' },
          { base: 'b', ours: 'b1', theirs: 'b2' },
        ]);
      });
    });
  });
});

describe('canNeedSourceMerge', () => {
  describe('Given only ours renamed, and both sides changed the source', () => {
    describe('When a source merge is asked about', () => {
      it('Then one can be needed', () => {
        // Arrange
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[NEW, ID_EDIT]]);
        const theirs = tree([
          [OLD, ID_OTHER],
          [NEW, ID_ADDED],
        ]);
        const sut = canNeedSourceMerge;

        // Act
        const result = sut(base, ours, theirs, { ours: RENAME, theirs: [] });

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given renames whose sources the other side left as they were', () => {
    describe('When a source merge is asked about', () => {
      it.each([
        ['ours renamed', { ours: RENAME, theirs: [] }, [NEW, OLD]],
        ['theirs renamed', { ours: [], theirs: RENAME }, [OLD, NEW]],
      ] as const)('Then none can be needed, where %s', (_who, renames, [our, their]) => {
        // Arrange
        const idAt = (path: FilePath): ObjectId => (path === NEW ? ID_EDIT : ID_BASE);
        const base = tree([[OLD, ID_BASE]]);
        const ours = tree([[our, idAt(our)]]);
        const theirs = tree([[their, idAt(their)]]);
        const sut = canNeedSourceMerge;

        // Act
        const result = sut(base, ours, theirs, renames);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given theirs renamed two files, and both sides changed only one of them', () => {
    describe('When a source merge is asked about', () => {
      it('Then one can be needed', () => {
        // Arrange
        const base = tree([
          [OLD, ID_BASE],
          ['q', ID_BASE],
        ]);
        const ours = tree([
          [OLD, ID_OTHER],
          ['q', ID_BASE],
        ]);
        const theirs = tree([
          [NEW, ID_EDIT],
          ['r', ID_EDIT],
        ]);
        const theirRenames = [...RENAME, { oldPath: 'q' as FilePath, newPath: 'r' as FilePath }];
        const sut = canNeedSourceMerge;

        // Act
        const result = sut(base, ours, theirs, { ours: [], theirs: theirRenames });

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('takenSplits', () => {
  const MINE = 'mine' as FilePath;
  const THEIRS = 'theirs' as FilePath;
  const SPLIT: MergeRenames = {
    ours: [{ oldPath: OLD, newPath: MINE }],
    theirs: [{ oldPath: OLD, newPath: THEIRS }],
  };
  const baseTree = tree([[OLD, ID_BASE]]);

  describe('Given a source split whose theirs path the ours side holds', () => {
    describe('When the taken splits are listed', () => {
      it('Then the two renames, the merge at the source and the three-way mode are listed', () => {
        // Arrange
        const ours = tree([
          [MINE, ID_EDIT],
          [THEIRS, ID_ADDED],
        ]);
        const theirs = tree([[THEIRS, ID_OTHER]]);
        const sut = takenSplits;

        // Act
        const result = sut(baseTree, ours, theirs, SPLIT);

        // Assert
        expect(result).toEqual([
          {
            renames: [SPLIT.ours[0], SPLIT.theirs[0]],
            mode: FILE_MODE.REGULAR,
            settled: undefined,
            merge: {
              path: OLD,
              baseId: ID_BASE,
              ourId: ID_EDIT,
              theirId: ID_OTHER,
              baseMode: FILE_MODE.REGULAR,
              ourMode: FILE_MODE.REGULAR,
              theirMode: FILE_MODE.REGULAR,
              sidePaths: { base: OLD, ours: MINE, theirs: THEIRS },
              extraMarkerSize: 1,
            },
          },
        ]);
      });

      it('Then a side that left the content as the base has yields the other side as settled', () => {
        // Arrange
        const ours = tree([
          [MINE, ID_BASE],
          [THEIRS, ID_ADDED],
        ]);
        const theirs = tree([[THEIRS, ID_OTHER]]);
        const sut = takenSplits;

        // Act
        const result = sut(baseTree, ours, theirs, SPLIT);

        // Assert
        expect(result.map(({ settled }) => settled)).toEqual([ID_OTHER]);
      });
    });
  });

  describe('Given a source split whose ours path the theirs side holds', () => {
    describe('When the taken splits are listed', () => {
      it('Then the split is listed', () => {
        // Arrange
        const ours = tree([[MINE, ID_EDIT]]);
        const theirs = tree([
          [THEIRS, ID_OTHER],
          [MINE, ID_ADDED],
        ]);
        const sut = takenSplits;

        // Act
        const result = sut(baseTree, ours, theirs, SPLIT);

        // Assert
        expect(result.map(({ merge }) => [merge.ourId, merge.theirId])).toEqual([
          [ID_EDIT, ID_OTHER],
        ]);
      });
    });
  });

  describe('Given a source split whose new paths are both free', () => {
    describe('When the taken splits are listed', () => {
      it('Then nothing is listed', () => {
        // Arrange
        const ours = tree([[MINE, ID_EDIT]]);
        const theirs = tree([[THEIRS, ID_OTHER]]);
        const sut = takenSplits;

        // Act
        const result = sut(baseTree, ours, theirs, SPLIT);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given both sides renamed the source alike', () => {
    describe('When the taken splits are listed', () => {
      it('Then nothing is listed', () => {
        // Arrange
        const ours = tree([[MINE, ID_EDIT]]);
        const theirs = tree([[MINE, ID_OTHER]]);
        const renames: MergeRenames = {
          ours: SPLIT.ours,
          theirs: [{ oldPath: OLD, newPath: MINE }],
        };
        const sut = takenSplits;

        // Act
        const result = sut(baseTree, ours, theirs, renames);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given only one side renamed the source', () => {
    describe('When the taken splits are listed', () => {
      it('Then nothing is listed', () => {
        // Arrange
        const ours = tree([[MINE, ID_EDIT]]);
        const theirs = tree([[MINE, ID_OTHER]]);
        const renames: MergeRenames = { ours: SPLIT.ours, theirs: [] };
        const sut = takenSplits;

        // Act
        const result = sut(baseTree, ours, theirs, renames);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a split whose source the base lacks', () => {
    describe('When the taken splits are listed', () => {
      it('Then nothing is listed', () => {
        // Arrange
        const ours = tree([
          [MINE, ID_EDIT],
          [THEIRS, ID_ADDED],
        ]);
        const theirs = tree([[THEIRS, ID_OTHER]]);
        const sut = takenSplits;

        // Act
        const result = sut(tree([]), ours, theirs, SPLIT);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('applyMergeRenames — a split rename whose new path is taken', () => {
  const MINE = 'mine' as FilePath;
  const THEIRS = 'theirs' as FilePath;
  const splitWith = (mergedSource: FlatTreeEntry): MergeRenames => ({
    ours: [{ oldPath: OLD, newPath: MINE, mergedSource }],
    theirs: [{ oldPath: OLD, newPath: THEIRS, mergedSource }],
  });
  const base = tree([[OLD, ID_BASE]]);

  describe('Given a split with a merged source and ours holding theirs’ new path', () => {
    describe('When the renames are applied', () => {
      it('Then both renaming entries carry the merged source and the forced conflict holds it', () => {
        // Arrange
        const ours = tree([
          [MINE, ID_EDIT],
          [THEIRS, ID_ADDED],
        ]);
        const theirs = tree([[THEIRS, ID_OTHER]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, splitWith(entry(ID_MERGED)));

        // Assert
        expect(result.ours?.entries.get(MINE)).toEqual(entry(ID_MERGED));
        expect(result.theirs?.entries.get(THEIRS)).toEqual(entry(ID_MERGED));
        expect(result.forced.get(MINE)).toEqual({
          type: 'rename-rename',
          path: MINE,
          ourId: ID_MERGED,
          ourMode: FILE_MODE.REGULAR,
        });
      });
    });
  });

  describe('Given a split with a merged source and theirs holding ours’ new path', () => {
    describe('When the renames are applied', () => {
      it('Then both renaming entries carry the merged source and ours’ new path is marked', () => {
        // Arrange
        const ours = tree([[MINE, ID_EDIT]]);
        const theirs = tree([
          [THEIRS, ID_OTHER],
          [MINE, ID_ADDED],
        ]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, splitWith(entry(ID_MERGED)));

        // Assert
        expect(result.ours?.entries.get(MINE)).toEqual(entry(ID_MERGED));
        expect(result.theirs?.entries.get(THEIRS)).toEqual(entry(ID_MERGED));
        expect(result.theirs?.entries.get(MINE)).toEqual(entry(ID_ADDED));
        expect([...result.pathConflicts]).toEqual([[MINE, 'rename-rename']]);
      });
    });
  });

  describe('Given a split with a merged source and both new paths free', () => {
    describe('When the renames are applied', () => {
      it('Then the merged source is ignored and the split is recorded as before', () => {
        // Arrange
        const ours = tree([[MINE, ID_EDIT]]);
        const theirs = tree([[THEIRS, ID_OTHER]]);
        const sut = applyMergeRenames;

        // Act
        const result = sut(base, ours, theirs, splitWith(entry(ID_MERGED)));

        // Assert
        expect(result.ours?.entries.get(MINE)).toEqual(entry(ID_EDIT));
        expect(result.theirs?.entries.get(THEIRS)).toEqual(entry(ID_OTHER));
        expect(result.splitRenames.map((split) => split.paths)).toEqual([
          { base: OLD, ours: MINE, theirs: THEIRS },
        ]);
      });
    });
  });
});
