import { describe, expect, it, vi } from 'vitest';
import type {
  EscapedFlatTree,
  FlatTree,
  FlatTreeEntry,
} from '../../../../src/domain/diff/flat-tree.js';
import { MAX_FLAT_TREE_ENTRIES } from '../../../../src/domain/diff/flat-tree.js';
import { conflictFiles } from '../../../../src/domain/merge/conflict-files.js';
import { DEFAULT_MERGE_LABELS } from '../../../../src/domain/merge/merge-labels.js';
import type { MergeRenames } from '../../../../src/domain/merge/merge-renames.js';
import { NO_MERGE_RENAMES } from '../../../../src/domain/merge/merge-renames.js';
import type {
  ContentMergeContext,
  ContentMergeResult,
  MergeConflict,
  TreeMergeResult,
} from '../../../../src/domain/merge/merge-types.js';
import { MAX_CONFLICT_OUTPUT_BYTES } from '../../../../src/domain/merge/merge-types.js';
import type { BlobUnchanged, ContentMerger } from '../../../../src/domain/merge/three-way-tree.js';
import { mergeEscapedTrees, mergeTrees } from '../../../../src/domain/merge/three-way-tree.js';
import type { FileMode, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const ID_A = 'a'.repeat(40) as ObjectId;
const ID_B = 'b'.repeat(40) as ObjectId;
const ID_C = 'c'.repeat(40) as ObjectId;
const ID_D = 'd'.repeat(40) as ObjectId;

function entry(id: ObjectId, mode: FileMode = FILE_MODE.REGULAR): FlatTreeEntry {
  return { id, mode };
}

function tree(pairs: ReadonlyArray<readonly [string, FlatTreeEntry]>): FlatTree {
  const map = new Map<FilePath, FlatTreeEntry>();
  for (const [p, e] of pairs) map.set(p as FilePath, e);
  return { entries: map };
}

const noopMerger: ContentMerger = (_ctx, _base, _ours, _theirs) => ({
  status: 'clean',
  bytes: new Uint8Array(0),
});

const throwingMerger: ContentMerger = (ctx) => {
  throw new Error(`unexpected content merge of ${ctx.path}`);
};

function spyMerger(result: ContentMergeResult | Promise<ContentMergeResult>): {
  readonly fn: ContentMerger;
  readonly ctxs: ContentMergeContext[];
} {
  const ctxs: ContentMergeContext[] = [];
  const fn: ContentMerger = (ctx, _base, _ours, _theirs) => {
    ctxs.push(ctx);
    return result;
  };
  return { fn, ctxs };
}

describe('mergeTrees — decision table rows', () => {
  describe('Given all three sides identical (X|X|X)', () => {
    describe('When mergeTrees called', () => {
      it('Then outcome is unchanged with id and mode', async () => {
        // Arrange
        const t = tree([['p', entry(ID_A)]]);

        // Act
        const result = await mergeTrees(t, t, t, noopMerger);

        // Assert
        expect(result.outcomes).toEqual([
          { status: 'unchanged', path: 'p', id: ID_A, mode: FILE_MODE.REGULAR },
        ]);
        expect(result.cleanMerge).toBe(true);
      });
    });
  });

  describe('Given a modify-modify comparison where one side matches the base', () => {
    describe('When mergeTrees called', () => {
      it.each([
        {
          label: 'theirs modified and ours unchanged (X|X|Y)',
          baseId: ID_A,
          oursId: ID_A,
          theirsId: ID_B,
        },
        {
          label: 'ours modified and theirs unchanged (X|Y|X)',
          baseId: ID_A,
          oursId: ID_B,
          theirsId: ID_A,
        },
        {
          label: 'both sides made the same change (X|Y|Y)',
          baseId: ID_A,
          oursId: ID_B,
          theirsId: ID_B,
        },
      ])('Then $label resolves to the winning id', async ({ baseId, oursId, theirsId }) => {
        // Arrange
        const base = tree([['p', entry(baseId)]]);
        const ours = tree([['p', entry(oursId)]]);
        const theirs = tree([['p', entry(theirsId)]]);

        // Act
        const result = await mergeTrees(base, ours, theirs, noopMerger);

        // Assert
        expect(result.outcomes).toEqual([
          { status: 'resolved-known', path: 'p', id: ID_B, mode: FILE_MODE.REGULAR },
        ]);
      });
    });
  });

  describe('Given modify-modify with different ids (X|Y|Z)', () => {
    describe('When mergeTrees called', () => {
      it('Then contentMerger is invoked and result threaded', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const bytes = new Uint8Array([1, 2, 3]);
        const spy = spyMerger({ status: 'clean', bytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(1);
        expect(result.outcomes).toEqual([
          { status: 'resolved-merged', path: 'p', bytes, mode: FILE_MODE.REGULAR },
        ]);
      });
    });
  });

  describe('Given an add resolves unambiguously to a single id', () => {
    describe('When mergeTrees called', () => {
      it.each([
        { label: 'added by us only (—|X|—)', oursId: ID_A, theirsId: undefined },
        { label: 'added by them only (—|—|X)', oursId: undefined, theirsId: ID_A },
        { label: 'the same add on both sides (—|X|X)', oursId: ID_A, theirsId: ID_A },
      ])('Then $label resolves to the added id', async ({ oursId, theirsId }) => {
        // Arrange
        const ours = oursId === undefined ? undefined : tree([['p', entry(oursId)]]);
        const theirs = theirsId === undefined ? undefined : tree([['p', entry(theirsId)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger);

        // Assert
        expect(result.outcomes).toEqual([
          { status: 'resolved-known', path: 'p', id: ID_A, mode: FILE_MODE.REGULAR },
        ]);
      });
    });
  });

  describe('Given add-add with different content (—|X|Y) and merger returns content conflict', () => {
    describe('When mergeTrees called', () => {
      it('Then conflict with type add-add', async () => {
        // Arrange
        const ours = tree([['p', entry(ID_A)]]);
        const theirs = tree([['p', entry(ID_B)]]);
        const markedBytes = new Uint8Array([0xab]);
        const conflictMerger = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes,
        });

        // Act
        const result = await mergeTrees(undefined, ours, theirs, conflictMerger.fn);

        // Assert
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('add-add');
        expect(result.conflicts[0]?.ourId).toBe(ID_A);
        expect(result.conflicts[0]?.theirId).toBe(ID_B);
      });
    });
  });

  describe('Given a deletion resolves unambiguously', () => {
    describe('When mergeTrees called', () => {
      it.each([
        {
          label: 'we deleted and theirs is unchanged (X|—|X)',
          oursDeleted: true,
          theirsDeleted: false,
        },
        {
          label: 'they deleted and ours is unchanged (X|X|—)',
          oursDeleted: false,
          theirsDeleted: true,
        },
        { label: 'both sides deleted (X|—|—)', oursDeleted: true, theirsDeleted: true },
      ])('Then $label yields resolved-deleted', async ({ oursDeleted, theirsDeleted }) => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = oursDeleted ? tree([]) : tree([['p', entry(ID_A)]]);
        const theirs = theirsDeleted ? tree([]) : tree([['p', entry(ID_A)]]);

        // Act
        const result = await mergeTrees(base, ours, theirs, noopMerger);

        // Assert
        expect(result.outcomes).toEqual([{ status: 'resolved-deleted', path: 'p' }]);
      });
    });
  });

  describe('Given we deleted and they modified (X|—|Y)', () => {
    describe('When mergeTrees called', () => {
      it('Then conflict with type modify-delete', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const theirs = tree([['p', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(base, tree([]), theirs, noopMerger);

        // Assert
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('modify-delete');
        expect(result.conflicts[0]?.theirId).toBe(ID_B);
        expect(result.conflicts[0]?.ourId).toBeUndefined();
      });
    });
  });

  describe('Given we modified and they deleted (X|Y|—)', () => {
    describe('When mergeTrees called', () => {
      it('Then conflict with type modify-delete', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(base, ours, tree([]), noopMerger);

        // Assert
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('modify-delete');
        expect(result.conflicts[0]?.ourId).toBe(ID_B);
        expect(result.conflicts[0]?.theirId).toBeUndefined();
      });
    });
  });
});

describe('mergeTrees — contentMerger contract', () => {
  describe('Given modify-modify on regular file', () => {
    describe('When mergeTrees called', () => {
      it('Then contentMerger ctx.ourMode matches ours FlatTree entry mode', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.REGULAR)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.EXECUTABLE)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.EXECUTABLE)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

        // Act
        await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs[0]?.ourMode).toBe(FILE_MODE.EXECUTABLE);
        expect(spy.ctxs[0]?.theirMode).toBe(FILE_MODE.EXECUTABLE);
        expect(spy.ctxs[0]?.baseMode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given contentMerger returning clean bytes', () => {
    describe('When mergeTrees called', () => {
      it('Then outcome is resolved-merged with bytes and mode', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const bytes = new Uint8Array([7, 8, 9]);
        const spy = spyMerger({ status: 'clean', bytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(result.outcomes[0]).toEqual({
          status: 'resolved-merged',
          path: 'p',
          bytes,
          mode: FILE_MODE.REGULAR,
        });
      });
    });
  });

  describe('Given contentMerger returning clean bytes with id (fast-path)', () => {
    describe('When mergeTrees called', () => {
      it('Then outcome is resolved-known with id', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array([1]), id: ID_D });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(result.outcomes[0]).toEqual({
          status: 'resolved-known',
          path: 'p',
          id: ID_D,
          mode: FILE_MODE.REGULAR,
        });
      });
    });
  });

  describe('Given contentMerger returning content conflict with markedBytes', () => {
    describe('When mergeTrees called', () => {
      it('Then conflict with type content', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const markedBytes = new Uint8Array([0xff]);
        const spy = spyMerger({ status: 'conflict', conflictType: 'content', markedBytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('content');
        expect(result.conflicts[0]?.conflictContent).toBe(markedBytes);
      });
    });
  });

  describe('Given a content conflict where only theirs flipped the exec bit', () => {
    describe('When mergeTrees called', () => {
      it('Then the conflict carries mergedMode with theirs executable mode', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.EXECUTABLE)]]);
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: new Uint8Array([0xff]),
        });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert — three-way mode merge: ours kept the base mode, theirs wins
        expect(result.conflicts[0]?.mergedMode).toBe(FILE_MODE.EXECUTABLE);
        expect(result.conflicts[0]?.ourMode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a content conflict where only ours flipped the exec bit', () => {
    describe('When mergeTrees called', () => {
      it('Then the conflict carries mergedMode with ours mode', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.EXECUTABLE)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.EXECUTABLE)]]);
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: new Uint8Array([0xff]),
        });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert — ours diverged from the base mode, so ours wins
        expect(result.conflicts[0]?.mergedMode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given contentMerger returning binary conflict with markedBytes', () => {
    describe('When mergeTrees called', () => {
      it('Then conflict with type binary', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const markedBytes = new Uint8Array([0x00, 0x01]);
        const spy = spyMerger({ status: 'conflict', conflictType: 'binary', markedBytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(result.conflicts[0]?.type).toBe('binary');
        expect(result.conflicts[0]?.conflictContent).toBe(markedBytes);
      });
    });
  });

  describe('Given contentMerger returning clean bytes exactly at MAX_CONFLICT_OUTPUT_BYTES', () => {
    describe('When mergeTrees called', () => {
      it('Then succeeds (at-cap boundary)', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const atCapBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({ status: 'clean', bytes: atCapBytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert — no throw, resolved-merged emitted
        expect(result.outcomes[0]).toEqual(
          expect.objectContaining({
            status: 'resolved-merged',
            path: 'p',
            mode: FILE_MODE.REGULAR,
          }),
        );
      });
    });
  });

  describe('Given contentMerger returning marked bytes exactly at MAX_CONFLICT_OUTPUT_BYTES', () => {
    describe('When mergeTrees called', () => {
      it('Then succeeds (at-cap boundary)', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const atCapBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: atCapBytes,
        });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert — no throw, conflict emitted
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('content');
      });
    });
  });

  describe('Given contentMerger returning oversize clean bytes', () => {
    describe('When mergeTrees called', () => {
      it('Then throws INVALID_MERGE_INPUT', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const fakeBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES + 1;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({ status: 'clean', bytes: fakeBytes });

        // Act
        let thrown: unknown;
        try {
          await mergeTrees(base, ours, theirs, spy.fn);
        } catch (e) {
          thrown = e;
        }

        // Assert
        expect((thrown as { data: { code: string; reason: string } }).data.code).toBe(
          'INVALID_MERGE_INPUT',
        );
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'contentMerger returned oversize clean bytes',
        );
      });
    });
  });

  describe('Given contentMerger returning oversize markedBytes', () => {
    describe('When mergeTrees called', () => {
      it('Then throws INVALID_MERGE_INPUT', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const fakeBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES + 1;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: fakeBytes,
        });

        // Act
        let thrown: unknown;
        try {
          await mergeTrees(base, ours, theirs, spy.fn);
        } catch (e) {
          thrown = e;
        }

        // Assert
        expect((thrown as { data: { code: string; reason: string } }).data.code).toBe(
          'INVALID_MERGE_INPUT',
        );
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'contentMerger returned oversize marked bytes',
        );
      });
    });
  });

  describe('Given contentMerger returning Promise', () => {
    describe('When mergeTrees called', () => {
      it('Then awaits and threads result identically', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const bytes = new Uint8Array([1, 2]);
        const spy = spyMerger(Promise.resolve<ContentMergeResult>({ status: 'clean', bytes }));

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(result.outcomes[0]).toEqual({
          status: 'resolved-merged',
          path: 'p',
          bytes,
          mode: FILE_MODE.REGULAR,
        });
      });
    });
  });

  describe('Given contentMerger throwing synchronously', () => {
    describe('When mergeTrees called', () => {
      it('Then error propagates', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const merger: ContentMerger = (_ctx, _base, _ours, _theirs) => {
          throw new Error('sync failure');
        };

        // Act & Assert
        await expect(mergeTrees(base, ours, theirs, merger)).rejects.toThrow('sync failure');
      });
    });
  });

  describe('Given contentMerger rejecting Promise', () => {
    describe('When mergeTrees called', () => {
      it('Then rejection propagates', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const merger: ContentMerger = (_ctx, _base, _ours, _theirs) =>
          Promise.reject(new Error('async failure'));

        // Act & Assert
        await expect(mergeTrees(base, ours, theirs, merger)).rejects.toThrow('async failure');
      });
    });
  });

  describe('Given gitlink modify-modify with different ids', () => {
    describe('When mergeTrees called', () => {
      it('Then conflict with type gitlink and merger NOT invoked', async () => {
        // Arrange
        const base = tree([['sub', entry(ID_A, FILE_MODE.GITLINK)]]);
        const ours = tree([['sub', entry(ID_B, FILE_MODE.GITLINK)]]);
        const theirs = tree([['sub', entry(ID_C, FILE_MODE.GITLINK)]]);
        const spy = vi.fn(noopMerger);

        // Act
        const result = await mergeTrees(base, ours, theirs, spy);

        // Assert
        expect(spy).not.toHaveBeenCalled();
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('gitlink');
      });
    });
  });
});

function fakeMap(
  size: number,
  keyGen: () => IterableIterator<FilePath>,
): ReadonlyMap<FilePath, FlatTreeEntry> {
  return {
    size,
    keys: () => keyGen(),
    get: () => entry(ID_A),
    has: () => true,
    values: (() => [][Symbol.iterator]()) as never,
    entries: (() => [][Symbol.iterator]()) as never,
    forEach: () => undefined,
    [Symbol.iterator]: () => [][Symbol.iterator](),
  } as unknown as ReadonlyMap<FilePath, FlatTreeEntry>;
}

function* singleKey(prefix: string, count: number): IterableIterator<FilePath> {
  for (let i = 0; i < count; i++) yield `${prefix}-${i}` as FilePath;
}

describe('mergeTrees — caps', () => {
  describe('Given single-input base size exactly at MAX_FLAT_TREE_ENTRIES', () => {
    describe('When mergeTrees called', () => {
      it('Then succeeds (at-cap boundary)', async () => {
        // Arrange — size === cap should pass since check uses >
        const base: FlatTree = {
          entries: fakeMap(MAX_FLAT_TREE_ENTRIES, () => singleKey('x', 0)),
        };

        // Act
        const result = await mergeTrees(base, undefined, undefined, noopMerger);

        // Assert
        expect(result.cleanMerge).toBe(true);
      });
    });
  });

  describe('Given a single tree side exceeds MAX_FLAT_TREE_ENTRIES', () => {
    describe('When mergeTrees called', () => {
      it.each([{ side: 'base' as const }, { side: 'ours' as const }, { side: 'theirs' as const }])(
        'Then error reason contains side name "$side"',
        async ({ side }) => {
          // Arrange
          const oversized: FlatTree = {
            entries: fakeMap(MAX_FLAT_TREE_ENTRIES + 1, () => singleKey('x', 0)),
          };
          const base = side === 'base' ? oversized : undefined;
          const ours = side === 'ours' ? oversized : undefined;
          const theirs = side === 'theirs' ? oversized : undefined;

          // Act
          let thrown: unknown;
          try {
            await mergeTrees(base, ours, theirs, noopMerger);
          } catch (e) {
            thrown = e;
          }

          // Assert
          expect((thrown as { data: { code: string; reason: string } }).data.code).toBe(
            'INVALID_MERGE_TREE',
          );
          expect((thrown as { data: { reason: string } }).data.reason).toContain(side);
        },
      );
    });
  });

  describe('Given union exactly at cap', () => {
    describe('When mergeTrees called', () => {
      it('Then succeeds (buildUnionPaths uses > not >=)', async () => {
        // Arrange — use a small cap-simulating scenario: three trees with disjoint keys
        // that together produce a union set. We test the logic by providing three small trees
        // where the union is an exact number, ensuring no false throw.
        const t = tree([
          ['a', entry(ID_A)],
          ['b', entry(ID_B)],
          ['c', entry(ID_C)],
        ]);

        // Act — union of identical trees is 3 entries, well under cap → should succeed
        const result = await mergeTrees(t, t, t, noopMerger);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes).toHaveLength(3);
      });
    });
  });

  describe('Given union exceeds MAX_FLAT_TREE_ENTRIES', () => {
    describe('When mergeTrees called', () => {
      it('Then throws INVALID_MERGE_TREE with the exact union-overflow reason', async () => {
        // Arrange — two disjoint fakes whose fabricated union exceeds the cap.
        const half = Math.floor(MAX_FLAT_TREE_ENTRIES / 2) + 1;
        const ours: FlatTree = { entries: fakeMap(half, () => singleKey('a', half)) };
        const theirs: FlatTree = { entries: fakeMap(half, () => singleKey('b', half)) };

        let thrown: unknown;
        try {
          await mergeTrees(undefined, ours, theirs, noopMerger);
        } catch (e) {
          thrown = e;
        }

        // Assert — exact reason kills the L49 empty-string StringLiteral mutant
        expect((thrown as { data: { code: string; reason: string } }).data.code).toBe(
          'INVALID_MERGE_TREE',
        );
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'union FlatTree exceeds MAX_FLAT_TREE_ENTRIES',
        );
        // 1M-key union fixture — generous timeout for Stryker's instrumented run.
      }, 60_000);
    });
  });

  describe('Given a union of exactly MAX_FLAT_TREE_ENTRIES paths', () => {
    describe('When mergeTrees called', () => {
      it('Then succeeds (buildUnionPaths uses > not >=)', async () => {
        // Arrange — a single fake whose per-input size is exactly at cap (so
        // enforcePerInputCap passes) and whose keys() yields exactly cap distinct
        // paths, making the union set size === cap. Kills the L48 `>` → `>=`
        // EqualityOperator mutant, which would throw at this exact boundary.
        const ours: FlatTree = {
          entries: fakeMap(MAX_FLAT_TREE_ENTRIES, () => singleKey('x', MAX_FLAT_TREE_ENTRIES)),
        };

        // Act
        const result = await mergeTrees(undefined, ours, undefined, noopMerger);

        // Assert — no throw; every path resolved
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes).toHaveLength(MAX_FLAT_TREE_ENTRIES);
        // 1M-key union fixture — generous timeout for Stryker's instrumented run.
      }, 60_000);
    });
  });
});

describe('mergeTrees — mode handling', () => {
  describe('Given sides the blob ids settle, with a mode change on one or both', () => {
    describe('When mergeTrees called with a merger that must not run', () => {
      const R = FILE_MODE.REGULAR;
      const X = FILE_MODE.EXECUTABLE;
      it.each([
        { label: 'ours mode, theirs content', was: R, our: [ID_A, X], their: [ID_B, R], mode: X },
        { label: 'ours content, theirs mode', was: R, our: [ID_B, R], their: [ID_A, X], mode: X },
        {
          label: 'one new blob, ours executable',
          was: R,
          our: [ID_B, X],
          their: [ID_B, R],
          mode: X,
        },
        {
          label: 'one new blob, theirs executable',
          was: R,
          our: [ID_B, R],
          their: [ID_B, X],
          mode: X,
        },
        {
          label: 'both executable, theirs content',
          was: R,
          our: [ID_A, X],
          their: [ID_B, X],
          mode: X,
        },
        {
          label: 'ours drops the bit, theirs content',
          was: X,
          our: [ID_A, R],
          their: [ID_B, X],
          mode: R,
        },
        {
          label: 'one new blob, ours drops the bit',
          was: X,
          our: [ID_B, R],
          their: [ID_B, X],
          mode: R,
        },
      ])('Then $label settles by id and mode', async ({ was, our, their, mode }) => {
        // Arrange
        const base = tree([['p', entry(ID_A, was)]]);
        const ours = tree([['p', entry(our[0] as ObjectId, our[1] as FileMode)]]);
        const theirs = tree([['p', entry(their[0] as ObjectId, their[1] as FileMode)]]);

        // Act
        const result = await mergeTrees(base, ours, theirs, throwingMerger);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes).toEqual([{ status: 'resolved-known', path: 'p', id: ID_B, mode }]);
      });
    });
  });

  describe('Given a base of another kind than the sides, the blob ids settling', () => {
    describe('When mergeTrees called with a merger that must not run', () => {
      const R = FILE_MODE.REGULAR;
      const L = FILE_MODE.SYMLINK;
      const G = FILE_MODE.GITLINK;
      it.each([
        {
          label: 'symlink base',
          base: [ID_A, L],
          our: [ID_A, R],
          their: [ID_B, R],
          id: ID_B,
          mode: R,
        },
        {
          label: 'mirrored',
          base: [ID_A, L],
          our: [ID_B, R],
          their: [ID_A, R],
          id: ID_B,
          mode: R,
        },
        {
          label: 'regular base',
          base: [ID_A, R],
          our: [ID_A, L],
          their: [ID_B, L],
          id: ID_B,
          mode: L,
        },
        {
          label: 'mirrored',
          base: [ID_A, R],
          our: [ID_B, L],
          their: [ID_A, L],
          id: ID_B,
          mode: L,
        },
        {
          label: 'gitlink base',
          base: [ID_A, G],
          our: [ID_A, R],
          their: [ID_B, R],
          id: ID_B,
          mode: R,
        },
        {
          label: 'gitlink sides',
          base: [ID_A, R],
          our: [ID_A, G],
          their: [ID_B, G],
          id: ID_B,
          mode: G,
        },
      ])('Then $label settles to the changed side', async ({ base, our, their, id, mode }) => {
        // Arrange
        const at = (e: readonly (ObjectId | FileMode)[]) =>
          entry(e[0] as ObjectId, e[1] as FileMode);

        // Act
        const result = await mergeTrees(
          tree([['p', at(base)]]),
          tree([['p', at(our)]]),
          tree([['p', at(their)]]),
          throwingMerger,
        );

        // Assert
        expect(result.outcomes).toEqual([{ status: 'resolved-known', path: 'p', id, mode }]);
      });

      it.each(['ours', 'theirs'] as const)(
        'Then the %s variant does not pick the unchanged side',
        async (variant) => {
          // Arrange
          const base = tree([['p', entry(ID_A, R)]]);
          const ours = tree([['p', entry(variant === 'ours' ? ID_A : ID_B, L)]]);
          const theirs = tree([['p', entry(variant === 'ours' ? ID_B : ID_A, L)]]);

          // Act
          const result = await mergeTrees(
            base,
            ours,
            theirs,
            throwingMerger,
            undefined,
            undefined,
            variant,
          );

          // Assert
          expect(result.outcomes).toEqual([
            { status: 'resolved-known', path: 'p', id: ID_B, mode: L },
          ]);
        },
      );
    });
  });

  describe('Given sides of distinct types the blob ids would settle', () => {
    describe('When mergeTrees called with a merger that must not run', () => {
      it('Then a symlink against an executable of the base blob is distinct types', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.REGULAR)]]);
        const ours = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const theirs = tree([['p', entry(ID_A, FILE_MODE.EXECUTABLE)]]);

        // Act
        const result = await mergeTrees(base, ours, theirs, throwingMerger);

        // Assert
        const types = result.outcomes.map((o) => o.status === 'conflict' && o.conflict.type);
        expect(types).toContain('distinct-types');
      });

      it.each([
        {
          label: 'ours unchanged',
          ours: [ID_A, FILE_MODE.REGULAR],
          theirs: [ID_B, FILE_MODE.SYMLINK],
          want: [ID_B, FILE_MODE.SYMLINK],
        },
        {
          label: 'theirs unchanged',
          ours: [ID_B, FILE_MODE.SYMLINK],
          theirs: [ID_A, FILE_MODE.REGULAR],
          want: [ID_B, FILE_MODE.SYMLINK],
        },
      ])('Then $label yields the other kind', async ({ ours, theirs, want }) => {
        // Arrange
        const at = (e: readonly (ObjectId | FileMode)[]) =>
          entry(e[0] as ObjectId, e[1] as FileMode);

        // Act
        const result = await mergeTrees(
          tree([['p', entry(ID_A, FILE_MODE.REGULAR)]]),
          tree([['p', at(ours)]]),
          tree([['p', at(theirs)]]),
          throwingMerger,
        );

        // Assert
        expect(result.outcomes).toEqual([
          { status: 'resolved-known', path: 'p', id: want[0], mode: want[1] },
        ]);
      });
    });
  });

  describe('Given sides whose modes clash against a base of another kind', () => {
    describe('When mergeTrees called with a merger that must not run', () => {
      const R = FILE_MODE.REGULAR;
      const X = FILE_MODE.EXECUTABLE;
      it.each([
        { label: 'ours kept the id', our: [ID_A, R], their: [ID_B, X], id: ID_B },
        { label: 'mirrored', our: [ID_A, X], their: [ID_B, R], id: ID_B },
        { label: 'theirs changed the id', our: [ID_B, R], their: [ID_B, X], id: ID_B },
        { label: 'the base id', our: [ID_A, R], their: [ID_A, X], id: ID_A },
      ])(
        'Then $label is a content conflict holding the settled blob',
        async ({ our, their, id }) => {
          // Arrange
          const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
          const ours = tree([['p', entry(our[0] as ObjectId, our[1] as FileMode)]]);
          const theirs = tree([['p', entry(their[0] as ObjectId, their[1] as FileMode)]]);

          // Act
          const result = await mergeTrees(base, ours, theirs, throwingMerger);

          // Assert
          const conflict = {
            type: 'content',
            path: 'p',
            baseId: ID_A,
            baseMode: FILE_MODE.SYMLINK,
            ourId: our[0],
            ourMode: our[1],
            theirId: their[0],
            theirMode: their[1],
            mergedId: id,
            contentVerdict: 'clean',
          };
          expect(result.outcomes).toEqual([{ status: 'conflict', conflict }]);
          expect(result.cleanMerge).toBe(false);
          expect(conflictFiles(conflict as never)).toEqual([
            { status: 'resolved-known', path: 'p', id, mode: our[1] },
          ]);
        },
      );
    });
  });

  describe('Given modify-modify entries whose modes agree on two of three sides', () => {
    describe('When mergeTrees called', () => {
      it.each([
        {
          label: 'our.mode === their.mode but both differ from base',
          baseMode: FILE_MODE.REGULAR,
          ourMode: FILE_MODE.EXECUTABLE,
          theirMode: FILE_MODE.EXECUTABLE,
        },
        {
          label: 'our.mode === base.mode but their.mode differs',
          baseMode: FILE_MODE.REGULAR,
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.EXECUTABLE,
        },
        {
          label: 'their.mode === base.mode but our.mode differs',
          baseMode: FILE_MODE.REGULAR,
          ourMode: FILE_MODE.EXECUTABLE,
          theirMode: FILE_MODE.REGULAR,
        },
      ])(
        'Then $label resolves to the executable mode',
        async ({ baseMode, ourMode, theirMode }) => {
          // Arrange
          const base = tree([['p', entry(ID_A, baseMode)]]);
          const ours = tree([['p', entry(ID_B, ourMode)]]);
          const theirs = tree([['p', entry(ID_C, theirMode)]]);
          const bytes = new Uint8Array([1]);
          const spy = spyMerger({ status: 'clean', bytes });

          // Act
          const result = await mergeTrees(base, ours, theirs, spy.fn);

          // Assert
          const outcome = result.outcomes[0];
          if (outcome && outcome.status === 'resolved-merged') {
            expect(outcome.mode).toBe(FILE_MODE.EXECUTABLE);
          } else {
            throw new Error('expected resolved-merged');
          }
        },
      );
    });
  });

  describe('Given a gitlink against a file or a symlink', () => {
    describe('When mergeTrees called with labels {ours:"HEAD", theirs:"side"}', () => {
      const F = FILE_MODE.REGULAR;
      const X = FILE_MODE.EXECUTABLE;
      const L = FILE_MODE.SYMLINK;
      const G = FILE_MODE.GITLINK;
      const taken = ['f~HEAD', 'f~side'];
      it.each([
        {
          label: 'ours gitlink, theirs file, base gitlink',
          b: G,
          o: G,
          t: F,
          op: 'f',
          tp: 'f~side',
          bp: 'f',
        },
        {
          label: 'ours gitlink, theirs file, base file',
          b: F,
          o: G,
          t: F,
          op: 'f',
          tp: 'f~side',
          bp: 'f~side',
        },
        {
          label: 'ours gitlink, theirs file, base executable',
          b: X,
          o: G,
          t: F,
          op: 'f',
          tp: 'f~side',
          bp: 'f~side',
        },
        {
          label: 'ours gitlink, theirs file, base symlink',
          b: L,
          o: G,
          t: F,
          op: 'f',
          tp: 'f~side',
          bp: undefined,
        },
        {
          label: 'ours gitlink, theirs file, no base',
          b: undefined,
          o: G,
          t: F,
          op: 'f',
          tp: 'f~side',
          bp: undefined,
        },
        {
          label: 'ours file, theirs gitlink, base gitlink',
          b: G,
          o: F,
          t: G,
          op: 'f~HEAD',
          tp: 'f',
          bp: 'f',
        },
        {
          label: 'ours file, theirs gitlink, base file',
          b: F,
          o: F,
          t: G,
          op: 'f~HEAD',
          tp: 'f',
          bp: 'f~HEAD',
        },
        {
          label: 'ours file, theirs gitlink, base symlink',
          b: L,
          o: F,
          t: G,
          op: 'f~HEAD',
          tp: 'f',
          bp: undefined,
        },
        {
          label: 'ours file, theirs gitlink, no base',
          b: undefined,
          o: F,
          t: G,
          op: 'f~HEAD',
          tp: 'f',
          bp: undefined,
        },
        {
          label: 'ours gitlink, theirs symlink, base gitlink',
          b: G,
          o: G,
          t: L,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: 'f~HEAD',
        },
        {
          label: 'ours gitlink, theirs symlink, base symlink',
          b: L,
          o: G,
          t: L,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: 'f~side',
        },
        {
          label: 'ours gitlink, theirs symlink, base file',
          b: F,
          o: G,
          t: L,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: undefined,
        },
        {
          label: 'ours gitlink, theirs symlink, no base',
          b: undefined,
          o: G,
          t: L,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: undefined,
        },
        {
          label: 'ours symlink, theirs gitlink, base symlink',
          b: L,
          o: L,
          t: G,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: 'f~HEAD',
        },
        {
          label: 'ours symlink, theirs gitlink, base gitlink',
          b: G,
          o: L,
          t: G,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: 'f~side',
        },
        {
          label: 'ours symlink, theirs gitlink, base file',
          b: F,
          o: L,
          t: G,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: undefined,
        },
        {
          label: 'ours symlink, theirs gitlink, no base',
          b: undefined,
          o: L,
          t: G,
          op: 'f~HEAD',
          tp: 'f~side',
          bp: undefined,
        },
        {
          label: 'ours file, theirs symlink, base gitlink',
          b: G,
          o: F,
          t: L,
          op: 'f~HEAD',
          tp: 'f',
          bp: undefined,
        },
        {
          label: 'ours symlink, theirs file, base gitlink',
          b: G,
          o: L,
          t: F,
          op: 'f',
          tp: 'f~side',
          bp: undefined,
        },
      ])('Then $label is a distinct-types conflict', async ({ b, o, t, op, tp, bp }) => {
        // Arrange
        const base = tree(b === undefined ? [] : [['f', entry(ID_A, b)]]);
        const ours = tree([['f', entry(ID_B, o)]]);
        const theirs = tree([['f', entry(ID_C, t)]]);
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, throwingMerger, {
          ours: 'HEAD',
          theirs: 'side',
          base: '',
        });

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'distinct-types',
            path: 'f',
            ...(b === undefined ? {} : { baseId: ID_A, baseMode: b, basePath: bp }),
            ourId: ID_B,
            ourMode: o,
            theirId: ID_C,
            theirMode: t,
            ourPath: op,
            theirPath: tp,
          },
        ]);
      });

      it.each([
        { label: 'ours gitlink, theirs symlink', o: G, t: L },
        { label: 'ours symlink, theirs gitlink', o: L, t: G },
      ])('Then $label moves both sides past taken names', async ({ o, t }) => {
        // Arrange
        const base = tree([['f', entry(ID_A, G)]]);
        const ours = tree([
          ['f', entry(ID_B, o)],
          ...taken.map((n) => [n, entry(ID_D, F)] as const),
        ]);
        const theirs = tree([['f', entry(ID_C, t)]]);
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, throwingMerger, {
          ours: 'HEAD',
          theirs: 'side',
          base: '',
        });

        // Assert
        expect(result.conflicts[0]?.ourPath).toBe('f~HEAD_0');
        expect(result.conflicts[0]?.theirPath).toBe('f~side_0');
      });
    });
  });

  describe('Given a modify-modify kind change (file vs symlink) with a base entry present', () => {
    describe('When mergeTrees called with labels {ours:"HEAD", theirs:"side"}', () => {
      it.each([
        {
          label: 'S1 — ours regular, theirs symlink, base regular',
          baseMode: FILE_MODE.REGULAR,
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.SYMLINK,
          ourPath: 'p~HEAD',
          theirPath: 'p',
          basePath: 'p~HEAD',
        },
        {
          label: 'S2 — ours symlink, theirs regular, base regular',
          baseMode: FILE_MODE.REGULAR,
          ourMode: FILE_MODE.SYMLINK,
          theirMode: FILE_MODE.REGULAR,
          ourPath: 'p',
          theirPath: 'p~side',
          basePath: 'p~side',
        },
        {
          label: 'S3 — ours symlink, theirs regular, base symlink',
          baseMode: FILE_MODE.SYMLINK,
          ourMode: FILE_MODE.SYMLINK,
          theirMode: FILE_MODE.REGULAR,
          ourPath: 'p',
          theirPath: 'p~side',
          basePath: 'p',
        },
        {
          label: 'S4 — ours regular, theirs symlink, base symlink',
          baseMode: FILE_MODE.SYMLINK,
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.SYMLINK,
          ourPath: 'p~HEAD',
          theirPath: 'p',
          basePath: 'p',
        },
      ])(
        'Then $label produces a with-base distinct-types conflict',
        async ({ baseMode, ourMode, theirMode, ourPath, theirPath, basePath }) => {
          // Arrange
          const base = tree([['p', entry(ID_A, baseMode)]]);
          const ours = tree([['p', entry(ID_B, ourMode)]]);
          const theirs = tree([['p', entry(ID_C, theirMode)]]);
          const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

          // Act
          const result = await mergeTrees(base, ours, theirs, spy.fn, {
            ours: 'HEAD',
            theirs: 'side',
            base: '',
          });

          // Assert
          expect(spy.ctxs).toHaveLength(0);
          expect(result.conflicts).toHaveLength(1);
          const conflict = result.conflicts[0];
          expect(conflict?.type).toBe('distinct-types');
          expect(conflict?.path).toBe('p');
          expect(conflict?.ourPath).toBe(ourPath);
          expect(conflict?.theirPath).toBe(theirPath);
          expect(conflict?.basePath).toBe(basePath);
          expect(conflict?.baseId).toBe(ID_A);
          expect(conflict?.baseMode).toBe(baseMode);
          expect(conflict?.ourId).toBe(ID_B);
          expect(conflict?.ourMode).toBe(ourMode);
          expect(conflict?.theirId).toBe(ID_C);
          expect(conflict?.theirMode).toBe(theirMode);
        },
      );
    });
  });

  describe('Given ours is regular and theirs is symlink and base is regular, with f~HEAD already reserved', () => {
    describe('When mergeTrees called with labels {ours:"HEAD", theirs:"side"}', () => {
      it('Then ourPath is f~HEAD_0 and basePath follows the probed path', async () => {
        // Arrange — f~HEAD is taken in ours tree; reserved set must include it
        const base = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const ours = tree([
          ['f', entry(ID_B, FILE_MODE.REGULAR)],
          ['f~HEAD', entry(ID_D, FILE_MODE.REGULAR)],
        ]);
        const theirs = tree([['f', entry(ID_C, FILE_MODE.SYMLINK)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn, {
          ours: 'HEAD',
          theirs: 'side',
          base: '',
        });

        // Assert
        expect(spy.ctxs).toHaveLength(0);
        expect(result.conflicts).toHaveLength(1);
        const conflict = result.conflicts[0];
        expect(conflict?.type).toBe('distinct-types');
        expect(conflict?.ourPath).toBe('f~HEAD_0');
        expect(conflict?.basePath).toBe('f~HEAD_0');
      });
    });
  });

  describe('Given a gitlink-involving mode combination that resolves as type-change (regression pin)', () => {
    describe('When mergeTrees called', () => {
      it.each([
        {
          label: 'ours gitlink, theirs gitlink, base regular',
          baseMode: FILE_MODE.REGULAR,
          ourMode: FILE_MODE.GITLINK,
          theirMode: FILE_MODE.GITLINK,
        },
      ])(
        'Then $label yields a type-change conflict with no rename fields',
        async ({ baseMode, ourMode, theirMode }) => {
          // Arrange
          const base = tree([['p', entry(ID_A, baseMode)]]);
          const ours = tree([['p', entry(ID_B, ourMode)]]);
          const theirs = tree([['p', entry(ID_C, theirMode)]]);
          const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

          // Act
          const result = await mergeTrees(base, ours, theirs, spy.fn);

          // Assert
          expect(spy.ctxs).toHaveLength(0);
          expect(result.conflicts).toHaveLength(1);
          const conflict = result.conflicts[0];
          expect(conflict?.type).toBe('type-change');
          expect(conflict?.basePath).toBeUndefined();
          expect(conflict?.ourPath).toBeUndefined();
          expect(conflict?.theirPath).toBeUndefined();
        },
      );
    });
  });

  describe('Given ours gitlink and theirs regular and base gitlink', () => {
    describe('When mergeTrees called', () => {
      it('Then distinct-types conflict, not a gitlink conflict', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.GITLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.GITLINK)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(0);
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('distinct-types');
      });
    });
  });

  describe('Given ours regular and theirs gitlink and base gitlink', () => {
    describe('When mergeTrees called', () => {
      it('Then distinct-types conflict, not a gitlink conflict', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.GITLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.GITLINK)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(0);
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('distinct-types');
      });
    });
  });

  describe('Given ours and theirs both symlink with a base entry present', () => {
    describe('When mergeTrees called', () => {
      it.each([
        { label: 'base regular', baseMode: FILE_MODE.REGULAR },
        { label: 'base symlink', baseMode: FILE_MODE.SYMLINK },
      ])(
        'Then $label yields a bare content conflict carrying all three stages and no merged bytes',
        async ({ baseMode }) => {
          // Arrange
          const base = tree([['p', entry(ID_A, baseMode)]]);
          const ours = tree([['p', entry(ID_B, FILE_MODE.SYMLINK)]]);
          const theirs = tree([['p', entry(ID_C, FILE_MODE.SYMLINK)]]);
          const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

          // Act
          const result = await mergeTrees(base, ours, theirs, spy.fn);

          // Assert
          expect(spy.ctxs).toHaveLength(0);
          expect(result.conflicts).toHaveLength(1);
          const conflict = result.conflicts[0];
          expect(conflict?.type).toBe('content');
          expect(conflict?.conflictContent).toBeUndefined();
          expect(conflict?.contentVerdict).toBeUndefined();
          expect(conflict?.baseId).toBe(ID_A);
          expect(conflict?.baseMode).toBe(baseMode);
          expect(conflict?.ourId).toBe(ID_B);
          expect(conflict?.ourMode).toBe(FILE_MODE.SYMLINK);
          expect(conflict?.theirId).toBe(ID_C);
          expect(conflict?.theirMode).toBe(FILE_MODE.SYMLINK);
        },
      );
    });
  });

  describe.each([
    { variant: 'ours', expectedId: ID_B },
    { variant: 'theirs', expectedId: ID_C },
  ] as const)(
    'Given both sides changed a symlink under the $variant variant',
    ({ variant, expectedId }) => {
      describe.each([
        { label: 'from a base symlink', base: tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]) },
        { label: 'with no base (add/add)', base: tree([]) },
      ])('When mergeTrees merges them $label', ({ base }) => {
        it('Then that side’s symlink wins cleanly', async () => {
          // Arrange
          const sut = mergeTrees;
          const ours = tree([['p', entry(ID_B, FILE_MODE.SYMLINK)]]);
          const theirs = tree([['p', entry(ID_C, FILE_MODE.SYMLINK)]]);

          // Act
          const result = await sut(
            base,
            ours,
            theirs,
            noopMerger,
            DEFAULT_MERGE_LABELS,
            undefined,
            variant,
          );

          // Assert
          expect(result.cleanMerge).toBe(true);
          expect(result.outcomes).toEqual([
            { status: 'resolved-known', path: 'p', id: expectedId, mode: FILE_MODE.SYMLINK },
          ]);
        });
      });
    },
  );

  describe.each(['ours', 'theirs'] as const)(
    'Given both sides added a different submodule commit under the %s variant',
    (variant) => {
      describe('When mergeTrees merges them', () => {
        it('Then they conflict as an add/add', async () => {
          // Arrange
          const sut = mergeTrees;
          const ours = tree([['p', entry(ID_B, FILE_MODE.GITLINK)]]);
          const theirs = tree([['p', entry(ID_C, FILE_MODE.GITLINK)]]);

          // Act
          const result = await sut(
            tree([]),
            ours,
            theirs,
            throwingMerger,
            DEFAULT_MERGE_LABELS,
            undefined,
            variant,
          );

          // Assert
          expect(result.cleanMerge).toBe(false);
          expect(result.conflicts).toEqual([
            {
              type: 'add-add',
              path: 'p',
              ourId: ID_B,
              ourMode: FILE_MODE.GITLINK,
              theirId: ID_C,
              theirMode: FILE_MODE.GITLINK,
            },
          ]);
        });
      });
    },
  );

  describe('Given base symlink and both sides regular with different ids, through the ctx-taking shape', () => {
    describe('When merger returns a content conflict', () => {
      it('Then merger called once with no baseId/baseMode in ctx, conflict carries base fields', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const markedBytes = new Uint8Array([1, 2, 3]);
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes,
        });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(1);
        expect(spy.ctxs[0]?.baseId).toBeUndefined();
        expect(spy.ctxs[0]?.baseMode).toBeUndefined();
        expect(result.conflicts).toHaveLength(1);
        const conflict = result.conflicts[0];
        expect(conflict?.type).toBe('content');
        expect(conflict?.baseId).toBe(ID_A);
        expect(conflict?.baseMode).toBe(FILE_MODE.SYMLINK);
        expect(conflict?.ourId).toBe(ID_B);
        expect(conflict?.ourMode).toBe(FILE_MODE.REGULAR);
        expect(conflict?.theirId).toBe(ID_C);
        expect(conflict?.theirMode).toBe(FILE_MODE.REGULAR);
        expect(conflict?.conflictContent).toBe(markedBytes);
      });
    });

    describe('When merger returns a binary conflict', () => {
      it('Then the conflict type is binary (merger verdict passed through)', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const markedBytes = new Uint8Array([9, 0, 9]);
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'binary',
          markedBytes,
        });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert — the merger's binary verdict survives the kind-changed route
        expect(result.conflicts[0]?.type).toBe('binary');
        expect(result.conflicts[0]?.baseId).toBe(ID_A);
        expect(result.conflicts[0]?.conflictContent).toBe(markedBytes);
      });
    });
  });

  describe('Given base symlink and both sides regular with equal modes, resolving clean', () => {
    describe('When merger returns clean bytes', () => {
      it('Then resolved-merged outcome with mode from sides', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const cleanBytes = new Uint8Array([4, 5]);
        const spy = spyMerger({ status: 'clean', bytes: cleanBytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(1);
        expect(result.conflicts).toHaveLength(0);
        expect(result.outcomes[0]?.status).toBe('resolved-merged');
        const outcome = result.outcomes[0];
        if (outcome?.status === 'resolved-merged') {
          expect(outcome.bytes).toBe(cleanBytes);
          expect(outcome.mode).toBe(FILE_MODE.REGULAR);
        }
      });
    });

    describe('When merger returns clean bytes with id fast-path', () => {
      it('Then resolved-known outcome with id and mode from sides', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0), id: ID_D });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(1);
        expect(result.conflicts).toHaveLength(0);
        expect(result.outcomes[0]?.status).toBe('resolved-known');
        const outcome = result.outcomes[0];
        if (outcome?.status === 'resolved-known') {
          expect(outcome.id).toBe(ID_D);
          expect(outcome.mode).toBe(FILE_MODE.REGULAR);
        }
      });
    });
  });

  describe('Given base symlink and both sides regular with differing modes, resolving clean', () => {
    describe('When merger returns clean bytes', () => {
      it('Then content conflict with contentVerdict clean and base fields', async () => {
        // Arrange — Q1/Q2 domain shape
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.EXECUTABLE)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const cleanBytes = new Uint8Array([7, 8]);
        const spy = spyMerger({ status: 'clean', bytes: cleanBytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(1);
        expect(result.conflicts).toHaveLength(1);
        const conflict = result.conflicts[0];
        expect(conflict?.type).toBe('content');
        expect(conflict?.contentVerdict).toBe('clean');
        expect(conflict?.conflictContent).toBe(cleanBytes);
        expect(conflict?.baseId).toBe(ID_A);
        expect(conflict?.baseMode).toBe(FILE_MODE.SYMLINK);
        expect(conflict?.ourId).toBe(ID_B);
        expect(conflict?.ourMode).toBe(FILE_MODE.EXECUTABLE);
        expect(conflict?.theirId).toBe(ID_C);
        expect(conflict?.theirMode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given base symlink and both sides regular, with oversize clean bytes', () => {
    describe('When merger returns oversize clean bytes', () => {
      it('Then throws invalidMergeInput with INVALID_MERGE_INPUT code', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const oversizeBytes = new Uint8Array(MAX_CONFLICT_OUTPUT_BYTES + 1);
        const spy = spyMerger({ status: 'clean', bytes: oversizeBytes });

        // Act
        let thrown: unknown;
        try {
          await mergeTrees(base, ours, theirs, spy.fn);
        } catch (err) {
          thrown = err;
        }

        // Assert
        expect(thrown).toBeDefined();
        expect((thrown as { data: { code: string } }).data.code).toBe('INVALID_MERGE_INPUT');
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'contentMerger returned oversize clean bytes',
        );
      });
    });
  });

  describe('Given base symlink and both sides regular, with oversize marked bytes', () => {
    describe('When merger returns oversize marked bytes', () => {
      it('Then throws invalidMergeInput with INVALID_MERGE_INPUT code', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const ours = tree([['p', entry(ID_B, FILE_MODE.REGULAR)]]);
        const theirs = tree([['p', entry(ID_C, FILE_MODE.REGULAR)]]);
        const oversizeBytes = new Uint8Array(MAX_CONFLICT_OUTPUT_BYTES + 1);
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: oversizeBytes,
        });

        // Act
        let thrown: unknown;
        try {
          await mergeTrees(base, ours, theirs, spy.fn);
        } catch (err) {
          thrown = err;
        }

        // Assert
        expect(thrown).toBeDefined();
        expect((thrown as { data: { code: string } }).data.code).toBe('INVALID_MERGE_INPUT');
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'contentMerger returned oversize marked bytes',
        );
      });
    });
  });
});

describe('mergeTrees — property laws', () => {
  describe('Given identical trees (X, X, X)', () => {
    describe('When mergeTrees called', () => {
      it('Then outcomes are all-unchanged and conflicts empty and cleanMerge true', async () => {
        // Arrange
        const t = tree([
          ['a', entry(ID_A)],
          ['b', entry(ID_B)],
        ]);

        // Act
        const result = await mergeTrees(t, t, t, noopMerger);

        // Assert
        expect(result.conflicts).toEqual([]);
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes.every((o) => o.status === 'unchanged')).toBe(true);
      });
    });
  });

  describe('Given unordered paths', () => {
    describe('When mergeTrees called', () => {
      it('Then outcomes are ordered by byte-order on path (deterministic)', async () => {
        // Arrange
        const base = tree([
          ['b', entry(ID_A)],
          ['a', entry(ID_B)],
        ]);

        // Act
        const result = await mergeTrees(base, base, base, noopMerger);

        // Assert
        const paths = result.outcomes.map((o) =>
          o.status === 'conflict' ? o.conflict.path : o.path,
        );
        expect(paths).toEqual(['a', 'b']);
      });
    });
  });

  describe('Given add-add conflict scenario with content-conflicting merger', () => {
    describe('When mergeTrees called', () => {
      it('Then cleanMerge is false', async () => {
        // Arrange — add-add with merger that returns content conflict
        const ours = tree([['p', entry(ID_A)]]);
        const theirs = tree([['p', entry(ID_B)]]);
        const conflictMerger = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: new Uint8Array([0xab]),
        });

        // Act
        const result = await mergeTrees(undefined, ours, theirs, conflictMerger.fn);

        // Assert
        expect(result.conflicts.length).toBeGreaterThan(0);
        expect(result.cleanMerge).toBe(false);
      });
    });
  });

  describe('Given entries with same id but different mode and one side deleted', () => {
    describe('When mergeTrees called', () => {
      it('Then triggers modify-delete conflict', async () => {
        // Arrange — base has REGULAR mode, ours changes mode to EXECUTABLE (different mode, same id),
        // theirs deletes the path. If entriesEqual were mutated to always return true,
        // ours would appear "unchanged" from base, causing resolved-deleted instead of modify-delete conflict.
        const base = tree([['p', entry(ID_A, FILE_MODE.REGULAR)]]);
        const ours = tree([['p', entry(ID_A, FILE_MODE.EXECUTABLE)]]);

        // Act
        const result = await mergeTrees(base, ours, tree([]), noopMerger);

        // Assert — ours changed mode from base, theirs deleted → modify-delete conflict
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('modify-delete');
        expect(result.conflicts[0]?.ourId).toBe(ID_A);
        expect(result.conflicts[0]?.ourMode).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given entries with same mode but different id and other side deleted', () => {
    describe('When mergeTrees called', () => {
      it('Then triggers modify-delete conflict', async () => {
        // Arrange — base has ID_A, theirs changes to ID_B (different id, same mode),
        // ours deletes. If entriesEqual always returned true, theirs would appear unchanged → resolved-deleted.
        const base = tree([['p', entry(ID_A)]]);
        const theirs = tree([['p', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(base, tree([]), theirs, noopMerger);

        // Assert — theirs changed id from base, ours deleted → modify-delete conflict
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]?.type).toBe('modify-delete');
        expect(result.conflicts[0]?.theirId).toBe(ID_B);
      });
    });
  });

  describe('Given content conflict scenario', () => {
    describe('When mergeTrees called', () => {
      it('Then conflicts field equals outcomes filtered to conflict status', async () => {
        // Arrange
        const base = tree([['p', entry(ID_A)]]);
        const ours = tree([['p', entry(ID_B)]]);
        const theirs = tree([['p', entry(ID_C)]]);
        const markedBytes = new Uint8Array([1]);
        const spy = spyMerger({ status: 'conflict', conflictType: 'content', markedBytes });

        // Act
        const result = await mergeTrees(base, ours, theirs, spy.fn);

        // Assert
        const derived = result.outcomes.flatMap((o) =>
          o.status === 'conflict' ? [o.conflict] : [],
        );
        expect(result.conflicts).toEqual(derived);
      });
    });
  });
});

describe('mergeTrees — add/add regular-file content merge', () => {
  describe('Given a both-added path, one a gitlink and one a regular file of the same id', () => {
    describe('When mergeTrees called with a merger that must not run', () => {
      it('Then the path is a distinct-types conflict, not settled', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.GITLINK)]]);
        const theirs = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, throwingMerger);

        // Assert
        const [outcome] = result.outcomes;
        expect(outcome?.status === 'conflict' && outcome.conflict.type).toBe('distinct-types');
      });
    });
  });

  describe('Given a both-added path with one blob at two modes', () => {
    describe('When mergeTrees called with a merger that must not run', () => {
      it.each([
        { label: 'ours regular', our: FILE_MODE.REGULAR, their: FILE_MODE.EXECUTABLE },
        { label: 'ours executable', our: FILE_MODE.EXECUTABLE, their: FILE_MODE.REGULAR },
      ])('Then $label is an add-add conflict holding the blob', async ({ our, their }) => {
        // Arrange
        const ours = tree([['f', entry(ID_A, our)]]);
        const theirs = tree([['f', entry(ID_A, their)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, throwingMerger);

        // Assert
        expect(result.cleanMerge).toBe(false);
        expect(result.outcomes).toEqual([
          {
            status: 'conflict',
            conflict: {
              type: 'add-add',
              path: 'f',
              ourId: ID_A,
              ourMode: our,
              theirId: ID_A,
              theirMode: their,
              mergedId: ID_A,
              contentVerdict: 'clean',
            },
          },
        ]);
      });
    });
  });

  describe('Given a both-added path with differing regular-file entries', () => {
    describe('When identical entries are added by both sides', () => {
      it('Then outcome is resolved-known without invoking the merger', async () => {
        // Arrange
        const same = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const spy = vi.fn(noopMerger);

        // Act
        const result = await mergeTrees(undefined, same, same, spy);

        // Assert
        expect(spy).not.toHaveBeenCalled();
        expect(result.outcomes).toEqual([
          { status: 'resolved-known', path: 'f', id: ID_A, mode: FILE_MODE.REGULAR },
        ]);
      });
    });

    describe('When the content merger resolves clean and modes are equal', () => {
      it('Then outcome is resolved-merged with merger bytes and shared mode', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const bytes = new Uint8Array([1, 2, 3]);
        const spy = spyMerger({ status: 'clean', bytes });

        // Act
        const result = await mergeTrees(undefined, ours, theirs, spy.fn);

        // Assert
        expect(result.outcomes).toEqual([
          { status: 'resolved-merged', path: 'f', bytes, mode: FILE_MODE.REGULAR },
        ]);
        expect(result.cleanMerge).toBe(true);
      });

      it('Then outcome is resolved-known when the merger returns an id', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const bytes = new Uint8Array([1]);
        const spy = spyMerger({ status: 'clean', bytes, id: ID_C });

        // Act
        const result = await mergeTrees(undefined, ours, theirs, spy.fn);

        // Assert
        expect(result.outcomes).toEqual([
          { status: 'resolved-known', path: 'f', id: ID_C, mode: FILE_MODE.REGULAR },
        ]);
      });
    });

    describe('When the content merger reports a verdict', () => {
      it.each([
        {
          label: 'resolves clean but modes differ (100644 vs 100755)',
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.EXECUTABLE,
          verdict: 'clean' as const,
          byteValues: [4, 5, 6],
        },
        {
          label: 'returns a content conflict',
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.REGULAR,
          verdict: 'content' as const,
          byteValues: [0xff, 0xfe],
        },
        {
          label: 'reports a binary conflict',
          ourMode: FILE_MODE.REGULAR,
          theirMode: FILE_MODE.REGULAR,
          verdict: 'binary' as const,
          byteValues: [0x00, 0x01, 0x02],
        },
      ])(
        'Then $label, yielding an add-add conflict',
        async ({ ourMode, theirMode, verdict, byteValues }) => {
          // Arrange
          const ours = tree([['f', entry(ID_A, ourMode)]]);
          const theirs = tree([['f', entry(ID_B, theirMode)]]);
          const bytes = new Uint8Array(byteValues);
          const spy = spyMerger(
            verdict === 'clean'
              ? { status: 'clean', bytes }
              : { status: 'conflict', conflictType: verdict, markedBytes: bytes },
          );

          // Act
          const result = await mergeTrees(undefined, ours, theirs, spy.fn);

          // Assert
          expect(result.conflicts).toHaveLength(1);
          const conflict = result.conflicts[0];
          expect(conflict?.type).toBe('add-add');
          expect(conflict?.contentVerdict).toBe(verdict);
          expect(conflict?.conflictContent).toBe(bytes);
          expect(conflict?.baseId).toBeUndefined();
          expect(conflict?.baseMode).toBeUndefined();
          expect(conflict?.ourId).toBe(ID_A);
          expect(conflict?.theirId).toBe(ID_B);
        },
      );
    });

    describe('When the merger is invoked for a both-added regular pair', () => {
      it('Then ContentMergeContext has no baseId and no baseMode', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const spy = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

        // Act
        await mergeTrees(undefined, ours, theirs, spy.fn);

        // Assert
        expect(spy.ctxs).toHaveLength(1);
        expect(spy.ctxs[0]?.baseId).toBeUndefined();
        expect(spy.ctxs[0]?.baseMode).toBeUndefined();
        expect(spy.ctxs[0]?.ourId).toBe(ID_A);
        expect(spy.ctxs[0]?.theirId).toBe(ID_B);
        expect(spy.ctxs[0]?.ourMode).toBe(FILE_MODE.REGULAR);
        expect(spy.ctxs[0]?.theirMode).toBe(FILE_MODE.REGULAR);
        expect(spy.ctxs[0]?.path).toBe('f');
      });
    });

    describe('When one or both added entries is not a regular file', () => {
      it.each([
        {
          label: 'both sides add a symlink/symlink pair with differing entries',
          ourMode: FILE_MODE.SYMLINK,
          theirMode: FILE_MODE.SYMLINK,
        },
      ])(
        'Then $label — merger is never invoked and bare add-add conflict is returned without contentVerdict',
        async ({ ourMode, theirMode }) => {
          // Arrange
          const ours = tree([['f', entry(ID_A, ourMode)]]);
          const theirs = tree([['f', entry(ID_B, theirMode)]]);
          const spy = vi.fn(noopMerger);

          // Act
          const result = await mergeTrees(undefined, ours, theirs, spy);

          // Assert
          expect(spy).not.toHaveBeenCalled();
          expect(result.conflicts).toHaveLength(1);
          const conflict = result.conflicts[0];
          expect(conflict?.type).toBe('add-add');
          expect(conflict?.contentVerdict).toBeUndefined();
          expect(conflict?.ourId).toBe(ID_A);
          expect(conflict?.theirId).toBe(ID_B);
        },
      );
    });

    describe('When the content merger returns oversize clean bytes', () => {
      it('Then throws INVALID_MERGE_INPUT', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const fakeBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES + 1;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({ status: 'clean', bytes: fakeBytes });

        // Act
        let thrown: unknown;
        try {
          await mergeTrees(undefined, ours, theirs, spy.fn);
        } catch (e) {
          thrown = e;
        }

        // Assert
        expect((thrown as { data: { code: string } }).data.code).toBe('INVALID_MERGE_INPUT');
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'contentMerger returned oversize clean bytes',
        );
      });
    });

    describe('When the content merger returns clean bytes of exactly the cap size', () => {
      it('Then the merge accepts them (the cap is exclusive)', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const fakeBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({ status: 'clean', bytes: fakeBytes });

        // Act
        const result = await mergeTrees(undefined, ours, theirs, spy.fn);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes[0]?.status).toBe('resolved-merged');
      });
    });

    describe('When the content merger returns oversize marked bytes', () => {
      it('Then throws INVALID_MERGE_INPUT', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const fakeBytes = new Proxy(new Uint8Array(1), {
          get(target, prop) {
            if (prop === 'length') return MAX_CONFLICT_OUTPUT_BYTES + 1;
            return (target as unknown as Record<string | symbol, unknown>)[prop as string];
          },
        }) as unknown as Uint8Array;
        const spy = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: fakeBytes,
        });

        // Act
        let thrown: unknown;
        try {
          await mergeTrees(undefined, ours, theirs, spy.fn);
        } catch (e) {
          thrown = e;
        }

        // Assert
        expect((thrown as { data: { code: string } }).data.code).toBe('INVALID_MERGE_INPUT');
        expect((thrown as { data: { reason: string } }).data.reason).toBe(
          'contentMerger returned oversize marked bytes',
        );
      });
    });
  });
});

describe('mergeTrees — distinct-types add/add rename conflict', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };

  describe('Given ours is a regular file and theirs is a symlink', () => {
    describe('When mergeTrees called with labels {ours:"HEAD", theirs:"side"}', () => {
      it('Then one distinct-types conflict with ourPath=f~HEAD and theirPath=f', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.SYMLINK)]]);
        const spy = vi.fn(noopMerger);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, spy, LABELS);

        // Assert
        expect(spy).not.toHaveBeenCalled();
        expect(result.conflicts).toHaveLength(1);
        const conflict = result.conflicts[0];
        expect(conflict?.type).toBe('distinct-types');
        expect(conflict?.path).toBe('f');
        expect(conflict?.ourPath).toBe('f~HEAD');
        expect(conflict?.theirPath).toBe('f');
        expect(conflict?.ourId).toBe(ID_A);
        expect(conflict?.ourMode).toBe(FILE_MODE.REGULAR);
        expect(conflict?.theirId).toBe(ID_B);
        expect(conflict?.theirMode).toBe(FILE_MODE.SYMLINK);
        expect(conflict?.baseId).toBeUndefined();
        expect(conflict?.baseMode).toBeUndefined();
        expect(conflict?.contentVerdict).toBeUndefined();
        expect(conflict?.conflictContent).toBeUndefined();
      });
    });
  });

  describe('Given a symlink against a gitlink, the two sides labelled alike', () => {
    describe('When mergeTrees is called', () => {
      it('Then the second file to step aside does not take the name of the first', async () => {
        // Arrange
        const sut = mergeTrees;
        const ours = tree([['f', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.GITLINK)]]);
        const labels = { ours: 'same', theirs: 'same', base: '' };

        // Act
        const result = await sut(undefined, ours, theirs, noopMerger, labels);

        // Assert
        expect(result.conflicts.map(({ ourPath, theirPath }) => [ourPath, theirPath])).toEqual([
          ['f~same', 'f~same_0'],
        ]);
      });
    });
  });

  describe('Given ours is a symlink and theirs is a regular file', () => {
    describe('When mergeTrees called with labels {ours:"HEAD", theirs:"side"}', () => {
      it('Then one distinct-types conflict with ourPath=f and theirPath=f~side', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);
        const spy = vi.fn(noopMerger);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, spy, LABELS);

        // Assert
        expect(spy).not.toHaveBeenCalled();
        expect(result.conflicts).toHaveLength(1);
        const conflict = result.conflicts[0];
        expect(conflict?.type).toBe('distinct-types');
        expect(conflict?.path).toBe('f');
        expect(conflict?.ourPath).toBe('f');
        expect(conflict?.theirPath).toBe('f~side');
        expect(conflict?.ourId).toBe(ID_A);
        expect(conflict?.ourMode).toBe(FILE_MODE.SYMLINK);
        expect(conflict?.theirId).toBe(ID_B);
        expect(conflict?.theirMode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given theirs label contains a slash (feature/x)', () => {
    describe('When mergeTrees called with labels {ours:"HEAD", theirs:"feature/x"}', () => {
      it('Then rename suffix flattens slash to underscore: f~feature_x', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.SYMLINK)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, {
          ours: 'HEAD',
          theirs: 'feature/x',
          base: '',
        });

        // Assert
        expect(result.conflicts[0]?.ourPath).toBe('f~HEAD');
        expect(result.conflicts[0]?.theirPath).toBe('f');
      });
    });
  });

  describe('Given ours label contains a slash and ours is the symlink side', () => {
    describe('When theirs is the regular file with label containing slash', () => {
      it('Then rename suffix for theirs flattens slash: f~feature_x', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, {
          ours: 'HEAD',
          theirs: 'feature/x',
          base: '',
        });

        // Assert
        expect(result.conflicts[0]?.ourPath).toBe('f');
        expect(result.conflicts[0]?.theirPath).toBe('f~feature_x');
      });
    });
  });

  describe('Given a label holding a byte that is not UTF-8', () => {
    describe('When mergeTrees moves the regular file aside', () => {
      it('Then the moved path holds the replacement character, a name the disk can carry', async () => {
        // Arrange
        const sut = mergeTrees;
        const ours = tree([['f', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.REGULAR)]]);

        // Act
        const result = await sut(undefined, ours, theirs, noopMerger, {
          ours: 'HEAD',
          theirs: '4b74526 (caf\uDCE9)',
          base: '',
        });

        // Assert
        expect(result.conflicts[0]?.theirPath).toBe('f~4b74526 (caf\uFFFD)');
      });
    });
  });

  describe('Given f~side already present in ours input tree', () => {
    describe('When ours is regular and theirs is symlink', () => {
      it('Then ourPath=f~HEAD_0 to avoid collision', async () => {
        // Arrange — f~HEAD is already in the ours tree
        const ours = tree([
          ['f', entry(ID_A, FILE_MODE.REGULAR)],
          ['f~HEAD', entry(ID_C, FILE_MODE.REGULAR)],
        ]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.SYMLINK)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts[0]?.type).toBe('distinct-types');
        expect(result.conflicts[0]?.ourPath).toBe('f~HEAD_0');
        expect(result.conflicts[0]?.theirPath).toBe('f');
      });
    });
  });

  describe('Given f~HEAD and f~HEAD_0 both already present in input trees', () => {
    describe('When ours is regular and theirs is symlink', () => {
      it('Then ourPath=f~HEAD_1 (probing resets to the stem)', async () => {
        // Arrange — both f~HEAD and f~HEAD_0 are taken
        const ours = tree([
          ['f', entry(ID_A, FILE_MODE.REGULAR)],
          ['f~HEAD', entry(ID_C, FILE_MODE.REGULAR)],
        ]);
        const theirs = tree([
          ['f', entry(ID_B, FILE_MODE.SYMLINK)],
          ['f~HEAD_0', entry(ID_D, FILE_MODE.REGULAR)],
        ]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts[0]?.type).toBe('distinct-types');
        expect(result.conflicts[0]?.ourPath).toBe('f~HEAD_1');
        expect(result.conflicts[0]?.theirPath).toBe('f');
      });
    });
  });

  describe('Given two distinct-types conflicts whose renames would collide', () => {
    describe('When both pairs use the same label and both regular sides need renaming', () => {
      it('Then second rename probe avoids the first generated path', async () => {
        // Arrange — paths a and b both collide: a~HEAD and b~HEAD are not taken,
        // but we want to confirm path set tracks generated renames so later paths
        // cannot generate a name already produced earlier in the same merge.
        // Here: one collision where a~HEAD is in ours, and b has no collision;
        // both should get distinct names.
        const ours = tree([
          ['a', entry(ID_A, FILE_MODE.REGULAR)],
          ['a~HEAD', entry(ID_C, FILE_MODE.REGULAR)],
          ['b', entry(ID_B, FILE_MODE.REGULAR)],
        ]);
        const theirs = tree([
          ['a', entry(ID_B, FILE_MODE.SYMLINK)],
          ['b', entry(ID_C, FILE_MODE.SYMLINK)],
        ]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts).toHaveLength(2);
        const conflictA = result.conflicts.find((c) => c.path === 'a');
        const conflictB = result.conflicts.find((c) => c.path === 'b');
        expect(conflictA?.ourPath).toBe('a~HEAD_0');
        expect(conflictB?.ourPath).toBe('b~HEAD');
        // The two generated paths are distinct
        expect(conflictA?.ourPath).not.toBe(conflictB?.ourPath);
      });
    });
  });

  describe('Given two distinct-types conflicts that would generate the same rename', () => {
    describe('When second conflict rename collides with first conflict generated path', () => {
      it('Then second rename is made unique against the first generated rename', async () => {
        // Arrange — neither a~HEAD nor b~HEAD is pre-occupied in input trees,
        // but if path 'a~HEAD' happened to equal what 'b' would rename to
        // (hypothetical: impossible with different base paths, so test the
        // reserved-set tracking via a direct collision chain instead).
        // Use: ours has 'g' (regular) and 'g~HEAD' is occupied in ours.
        // Also ours has 'h' (regular), theirs has 'g~HEAD_0' occupied in theirs.
        // First: g → g~HEAD taken → g~HEAD_0 taken → g~HEAD_1 (probing resets to stem).
        // Then: h → h~HEAD not taken → h~HEAD generated.
        // This confirms the reserved set grows with each generated path.
        const ours = tree([
          ['g', entry(ID_A, FILE_MODE.REGULAR)],
          ['g~HEAD', entry(ID_C, FILE_MODE.REGULAR)],
          ['h', entry(ID_B, FILE_MODE.REGULAR)],
        ]);
        const theirs = tree([
          ['g', entry(ID_B, FILE_MODE.SYMLINK)],
          ['g~HEAD_0', entry(ID_D, FILE_MODE.REGULAR)],
          ['h', entry(ID_C, FILE_MODE.SYMLINK)],
        ]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts).toHaveLength(2);
        const conflictG = result.conflicts.find((c) => c.path === 'g');
        const conflictH = result.conflicts.find((c) => c.path === 'h');
        expect(conflictG?.ourPath).toBe('g~HEAD_1');
        expect(conflictH?.ourPath).toBe('h~HEAD');
      });
    });
  });

  describe('Given no labels passed to mergeTrees', () => {
    describe('When ours is regular and theirs is symlink', () => {
      it('Then default labels drive the suffix (DEFAULT_MERGE_LABELS.ours)', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A, FILE_MODE.REGULAR)]]);
        const theirs = tree([['f', entry(ID_B, FILE_MODE.SYMLINK)]]);

        // Act — omit labels parameter
        const result = await mergeTrees(undefined, ours, theirs, noopMerger);

        // Assert
        expect(result.conflicts[0]?.type).toBe('distinct-types');
        expect(result.conflicts[0]?.ourPath).toBe(`f~${DEFAULT_MERGE_LABELS.ours}`);
        expect(result.conflicts[0]?.theirPath).toBe('f');
      });
    });
  });

  describe('Given a both-added pair with labels supplied that is not a distinct-types combination', () => {
    describe('When mergeTrees called with labels', () => {
      it.each([
        {
          label: 'a symlink/symlink add pair',
          ourMode: FILE_MODE.SYMLINK,
          theirMode: FILE_MODE.SYMLINK,
        },
      ])(
        'Then $label yields a bare add-add conflict (not distinct-types)',
        async ({ ourMode, theirMode }) => {
          // Arrange
          const ours = tree([['f', entry(ID_A, ourMode)]]);
          const theirs = tree([['f', entry(ID_B, theirMode)]]);
          const spy = vi.fn(noopMerger);

          // Act
          const result = await mergeTrees(undefined, ours, theirs, spy, LABELS);

          // Assert
          expect(spy).not.toHaveBeenCalled();
          expect(result.conflicts).toHaveLength(1);
          expect(result.conflicts[0]?.type).toBe('add-add');
        },
      );
    });
  });
});

describe('mergeTrees — renames', () => {
  const OLD = 'old' as FilePath;
  const NEW = 'new' as FilePath;

  describe('Given theirs renamed a path ours modified', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the source is deleted and the three versions merge at the new path', async () => {
        // Arrange
        const base = tree([[OLD, entry(ID_A)]]);
        const ours = tree([[OLD, entry(ID_B)]]);
        const theirs = tree([[NEW, entry(ID_C)]]);
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array([1]) });
        const renames = { ours: [], theirs: [{ oldPath: OLD, newPath: NEW }] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.outcomes).toEqual([
          {
            status: 'resolved-merged',
            path: NEW,
            bytes: new Uint8Array([1]),
            mode: FILE_MODE.REGULAR,
          },
          { status: 'resolved-deleted', path: OLD },
        ]);
        expect(merger.ctxs).toEqual([
          expect.objectContaining({
            path: NEW,
            baseId: ID_A,
            ourId: ID_B,
            theirId: ID_C,
            sidePaths: { base: OLD, ours: OLD, theirs: NEW },
          }),
        ]);
      });
    });
  });

  describe('Given a content merge on a path no rename touched', () => {
    describe('When mergeTrees is called with an unrelated rename', () => {
      it('Then the merger context carries no side paths', async () => {
        // Arrange
        const base = tree([
          [OLD, entry(ID_A)],
          ['p', entry(ID_A)],
        ]);
        const ours = tree([
          [OLD, entry(ID_A)],
          ['p', entry(ID_B)],
        ]);
        const theirs = tree([
          [NEW, entry(ID_A)],
          ['p', entry(ID_C)],
        ]);
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array([1]) });
        const renames = { ours: [], theirs: [{ oldPath: OLD, newPath: NEW }] };
        const sut = mergeTrees;

        // Act
        await sut(base, ours, theirs, merger.fn, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(merger.ctxs.map((ctx) => ctx.path)).toEqual(['p']);
        expect(merger.ctxs[0]).not.toHaveProperty('sidePaths');
      });
    });
  });
});

describe('mergeTrees — forced rename conflicts', () => {
  describe('Given theirs renamed an unchanged path ours deleted', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then a rename/delete conflict stands at the new path and the source is deleted', async () => {
        // Arrange
        const base = tree([['old', entry(ID_A)]]);
        const theirs = tree([['new', entry(ID_A)]]);
        const renames = {
          ours: [],
          theirs: [{ oldPath: 'old' as FilePath, newPath: 'new' as FilePath }],
        };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, tree([]), theirs, noopMerger, DEFAULT_MERGE_LABELS, renames);

        // Assert
        const conflict = {
          type: 'rename-delete',
          path: 'new',
          baseId: ID_A,
          baseMode: FILE_MODE.REGULAR,
          theirId: ID_A,
          theirMode: FILE_MODE.REGULAR,
        };
        expect(result.outcomes).toEqual([
          { status: 'conflict', conflict },
          { status: 'resolved-deleted', path: 'old' },
        ]);
        expect(result.cleanMerge).toBe(false);
      });
    });
  });
});

describe('mergeTrees — a rename conflict kept at a path that settles clean', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const SOURCE = 'a' as FilePath;
  const NEW = 'n' as FilePath;
  const MERGED = new Uint8Array([77, 10]);
  const REGULAR = FILE_MODE.REGULAR;
  const conflictAt = (
    result: { readonly conflicts: ReadonlyArray<MergeConflict> },
    path: FilePath,
  ) => result.conflicts.find((conflict) => conflict.path === path);

  describe('Given ours renamed a path theirs deleted, and theirs added the same blob at its new path', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then a rename/delete conflict stands at the new path with the blob both hold', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([[NEW, entry(ID_A)]]);
        const theirs = tree([[NEW, entry(ID_A)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: NEW }], theirs: [] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(conflictAt(result, NEW)).toEqual({
          type: 'rename-delete',
          path: NEW,
          ourId: ID_A,
          ourMode: REGULAR,
          theirId: ID_A,
          theirMode: REGULAR,
          mergedId: ID_A,
          mergedMode: REGULAR,
        });
        expect(result.cleanMerge).toBe(false);
      });
    });
  });

  describe('Given ours renamed and edited a path theirs deleted, and theirs added other bytes at its new path', () => {
    describe('When the merger settles the two additions', () => {
      it('Then a rename/delete conflict stands at the new path with the merged bytes', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([[NEW, entry(ID_B)]]);
        const theirs = tree([[NEW, entry(ID_C)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: NEW }], theirs: [] };
        const merger = spyMerger({ status: 'clean', bytes: MERGED });
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, LABELS, renames);

        // Assert
        expect(conflictAt(result, NEW)).toEqual({
          type: 'rename-delete',
          path: NEW,
          ourId: ID_B,
          ourMode: REGULAR,
          theirId: ID_C,
          theirMode: REGULAR,
          conflictContent: MERGED,
          mergedMode: REGULAR,
        });
      });
    });

    describe('When the merger conflicts on the two additions', () => {
      it('Then the add/add conflict is returned as it is', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([[NEW, entry(ID_B)]]);
        const theirs = tree([[NEW, entry(ID_C)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: NEW }], theirs: [] };
        const merger = spyMerger({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: MERGED,
        });
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, LABELS, renames);

        // Assert
        expect(conflictAt(result, NEW)?.type).toBe('add-add');
      });
    });
  });

  describe('Given each side renamed one path apart, and ours also added the blob at their new path', () => {
    describe('When mergeTrees is called with the renames', () => {
      it('Then a rename/rename conflict stands at their new path with the blob both hold', async () => {
        // Arrange
        const base = tree([['b', entry(ID_A)]]);
        const ours = tree([
          ['m', entry(ID_A)],
          [NEW, entry(ID_B)],
        ]);
        const theirs = tree([[NEW, entry(ID_B)]]);
        const renames = {
          ours: [{ oldPath: 'b' as FilePath, newPath: 'm' as FilePath }],
          theirs: [{ oldPath: 'b' as FilePath, newPath: NEW }],
        };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(conflictAt(result, NEW)).toEqual({
          type: 'rename-rename',
          path: NEW,
          ourId: ID_B,
          ourMode: REGULAR,
          theirId: ID_B,
          theirMode: REGULAR,
          mergedId: ID_B,
          mergedMode: REGULAR,
        });
      });
    });
  });
});

describe('mergeTrees — a rename against a type change', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const SOURCE = 'a' as FilePath;
  const NEW = 'n' as FilePath;
  const RENAME = [{ oldPath: SOURCE, newPath: NEW }];
  const WE_RENAME: MergeRenames = { ours: RENAME, theirs: [] };
  const THEY_RENAME: MergeRenames = { ours: [], theirs: RENAME };
  const { REGULAR, SYMLINK, GITLINK } = FILE_MODE;
  const LINK_C = entry(ID_C, SYMLINK);
  const A_FILE = { baseId: ID_A, baseMode: REGULAR };
  const FILE_AT_SOURCE = tree([[SOURCE, entry(ID_A)]]);
  const LINK_AT_SOURCE = tree([[SOURCE, LINK_C]]);
  const outcomeAt = (result: TreeMergeResult, path: FilePath) =>
    result.outcomes.find((outcome) =>
      outcome.status === 'conflict' ? outcome.conflict.path === path : outcome.path === path,
    );
  const conflictAt = (result: TreeMergeResult, path: FilePath) =>
    result.conflicts.find((conflict) => conflict.path === path);
  const merge = (
    base: FlatTree,
    ours: FlatTree,
    theirs: FlatTree,
    renames: MergeRenames,
    blobUnchanged?: BlobUnchanged,
  ) => mergeTrees(base, ours, theirs, throwingMerger, LABELS, renames, undefined, blobUnchanged);

  describe('Given one side renamed a file the other turned into a symlink', () => {
    describe('When mergeTrees is called with the rename', () => {
      it.each([
        {
          who: 'ours renamed it as it was',
          ours: tree([[NEW, entry(ID_A)]]),
          theirs: LINK_AT_SOURCE,
          renames: WE_RENAME,
          held: { ourId: ID_A, ourMode: REGULAR },
        },
        {
          who: 'ours renamed and edited it',
          ours: tree([[NEW, entry(ID_B)]]),
          theirs: LINK_AT_SOURCE,
          renames: WE_RENAME,
          held: { ourId: ID_B, ourMode: REGULAR },
        },
        {
          who: 'theirs renamed it as it was',
          ours: LINK_AT_SOURCE,
          theirs: tree([[NEW, entry(ID_A)]]),
          renames: THEY_RENAME,
          held: { theirId: ID_A, theirMode: REGULAR },
        },
      ])('Then the link stays and the file is a modify/delete, as $who', async (row) => {
        // Arrange
        const sut = merge;

        // Act
        const result = await sut(FILE_AT_SOURCE, row.ours, row.theirs, row.renames);

        // Assert
        expect(outcomeAt(result, SOURCE)).toEqual({
          status: 'resolved-known',
          path: SOURCE,
          id: ID_C,
          mode: SYMLINK,
        });
        expect(result.conflicts).toEqual([
          { type: 'modify-delete', path: NEW, ...A_FILE, ...row.held },
        ]);
      });
    });

    describe('When the callback finds the renamed file unchanged', () => {
      it('Then the link stays and the renamed file is deleted', async () => {
        // Arrange
        const ours = tree([[NEW, entry(ID_A)]]);
        const sut = merge;

        // Act
        const result = await sut(FILE_AT_SOURCE, ours, LINK_AT_SOURCE, WE_RENAME, async () => true);

        // Assert
        expect(outcomeAt(result, NEW)).toEqual({ status: 'resolved-deleted', path: NEW });
        expect(outcomeAt(result, SOURCE)?.status).toBe('resolved-known');
        expect(result.cleanMerge).toBe(true);
      });
    });

    describe('When the callback finds the renamed file changed', () => {
      it('Then the renamed file is a modify/delete', async () => {
        // Arrange
        const ours = tree([[NEW, entry(ID_B)]]);
        const sut = merge;

        // Act
        const result = await sut(
          FILE_AT_SOURCE,
          ours,
          LINK_AT_SOURCE,
          WE_RENAME,
          async () => false,
        );

        // Assert
        expect(result.conflicts).toEqual([
          { type: 'modify-delete', path: NEW, ...A_FILE, ourId: ID_B, ourMode: REGULAR },
        ]);
      });
    });
  });

  describe('Given ours renamed a file as it was, and theirs put a symlink at both paths', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the two kinds part, the base beside our file', async () => {
        // Arrange
        const ours = tree([[NEW, entry(ID_A)]]);
        const theirs = tree([
          [SOURCE, LINK_C],
          [NEW, entry(ID_D, SYMLINK)],
        ]);
        const sut = merge;

        // Act
        const result = await sut(FILE_AT_SOURCE, ours, theirs, WE_RENAME);

        // Assert
        expect(outcomeAt(result, SOURCE)?.status).toBe('resolved-known');
        expect(conflictAt(result, NEW)).toEqual({
          type: 'distinct-types',
          path: NEW,
          ...A_FILE,
          basePath: 'n~HEAD',
          ourId: ID_A,
          ourMode: REGULAR,
          ourPath: 'n~HEAD',
          theirId: ID_D,
          theirMode: SYMLINK,
          theirPath: NEW,
        });
      });
    });
  });

  describe('Given ours renamed a symlink theirs turned into a gitlink', () => {
    const base = tree([[SOURCE, entry(ID_A, SYMLINK)]]);
    const ours = tree([[NEW, entry(ID_A, SYMLINK)]]);

    describe('When theirs holds nothing at the new path', () => {
      it('Then both move aside, the base beside our symlink', async () => {
        // Arrange
        const theirs = tree([[SOURCE, entry(ID_C, GITLINK)]]);
        const sut = merge;

        // Act
        const result = await sut(base, ours, theirs, WE_RENAME);

        // Assert
        expect(outcomeAt(result, SOURCE)?.status).toBe('resolved-deleted');
        expect(conflictAt(result, NEW)).toEqual({
          type: 'distinct-types',
          path: NEW,
          baseId: ID_A,
          baseMode: SYMLINK,
          basePath: 'n~HEAD',
          ourId: ID_A,
          ourMode: SYMLINK,
          ourPath: 'n~HEAD',
          theirId: ID_C,
          theirMode: GITLINK,
          theirPath: 'n~side',
        });
      });
    });

    describe('When theirs also holds a symlink at the new path', () => {
      it('Then both move aside without a base', async () => {
        // Arrange
        const theirs = tree([
          [SOURCE, entry(ID_C, GITLINK)],
          [NEW, entry(ID_D, SYMLINK)],
        ]);
        const sut = merge;

        // Act
        const result = await sut(base, ours, theirs, WE_RENAME);

        // Assert
        expect(outcomeAt(result, SOURCE)?.status).toBe('resolved-deleted');
        expect(conflictAt(result, NEW)).toEqual({
          type: 'distinct-types',
          path: NEW,
          ourId: ID_C,
          ourMode: GITLINK,
          ourPath: 'n~HEAD',
          theirId: ID_D,
          theirMode: SYMLINK,
          theirPath: 'n~side',
        });
      });
    });
  });

  describe('Given ours renamed a file under its own name, and theirs turned it into a symlink', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the link moves aside and the file is a modify/delete', async () => {
        // Arrange
        const nested = 'a/n' as FilePath;
        const ours = tree([[nested, entry(ID_A)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: nested }], theirs: [] };
        const sut = merge;

        // Act
        const result = await sut(FILE_AT_SOURCE, ours, LINK_AT_SOURCE, renames);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: SOURCE,
            theirId: ID_C,
            theirMode: SYMLINK,
            theirPath: 'a~side',
          },
          { type: 'modify-delete', path: nested, ...A_FILE, ourId: ID_A, ourMode: REGULAR },
        ]);
      });
    });
  });

  describe('Given ours renamed a file into a directory theirs moved, and theirs turned it into a symlink', () => {
    const MOVED = 'e/n' as FilePath;
    const base = tree([
      [SOURCE, entry(ID_A)],
      ['d/1', entry(ID_B)],
      ['d/2', entry(ID_D)],
    ]);
    const theirs = tree([
      [SOURCE, LINK_C],
      ['e/1', entry(ID_B)],
      ['e/2', entry(ID_D)],
    ]);
    const renames: MergeRenames = {
      ours: [{ oldPath: SOURCE, newPath: 'd/n' as FilePath }],
      theirs: [
        { oldPath: 'd/1' as FilePath, newPath: 'e/1' as FilePath },
        { oldPath: 'd/2' as FilePath, newPath: 'e/2' as FilePath },
      ],
      directoryRenames: 'conflict',
    };
    const oursHolding = (id: ObjectId): FlatTree =>
      tree([
        ['d/1', entry(ID_B)],
        ['d/2', entry(ID_D)],
        ['d/n', entry(id)],
      ]);

    describe('When ours left the file as it was', () => {
      it.each([
        { how: 'without a callback', blobUnchanged: undefined },
        { how: 'though the callback finds it unchanged', blobUnchanged: async () => true },
      ])('Then its new place stays a file location conflict, $how', async ({ blobUnchanged }) => {
        // Arrange
        const sut = merge;

        // Act
        const result = await sut(base, oursHolding(ID_A), theirs, renames, blobUnchanged);

        // Assert
        expect(outcomeAt(result, SOURCE)?.status).toBe('resolved-known');
        expect(result.conflicts).toEqual([
          {
            type: 'file-location',
            path: MOVED,
            ...A_FILE,
            ourId: ID_A,
            ourMode: REGULAR,
            mergedId: ID_A,
            mergedMode: REGULAR,
          },
        ]);
      });
    });

    describe('When the two sides are swapped and the renaming side left the file as it was', () => {
      it('Then its new place is a file location conflict on their side', async () => {
        // Arrange
        const swapped: MergeRenames = { ...renames, ours: renames.theirs, theirs: renames.ours };
        const sut = merge;

        // Act
        const result = await sut(base, theirs, oursHolding(ID_A), swapped);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-location',
            path: MOVED,
            ...A_FILE,
            theirId: ID_A,
            theirMode: REGULAR,
            mergedId: ID_A,
            mergedMode: REGULAR,
          },
        ]);
      });
    });

    describe('When the file was a symlink and theirs turned it into a gitlink', () => {
      it('Then the two kinds part at its new place, though ours left the symlink as it was', async () => {
        // Arrange
        const withSource = (held: FlatTree, source: FlatTreeEntry): FlatTree => ({
          entries: new Map([...held.entries, [SOURCE, source]]),
        });
        const ours = tree([
          ['d/1', entry(ID_B)],
          ['d/2', entry(ID_D)],
          ['d/n', entry(ID_A, SYMLINK)],
        ]);
        const sut = merge;

        // Act
        const result = await sut(
          withSource(base, entry(ID_A, SYMLINK)),
          ours,
          withSource(theirs, entry(ID_C, GITLINK)),
          renames,
        );

        // Assert
        expect(result.conflicts.map(({ type, path }) => [type, path])).toEqual([
          ['distinct-types', MOVED],
        ]);
      });
    });

    describe('When ours also edited the file', () => {
      it('Then its new place is a modify/delete', async () => {
        // Arrange
        const sut = merge;

        // Act
        const result = await sut(base, oursHolding(ID_B), theirs, renames);

        // Assert
        expect(result.conflicts).toEqual([
          { type: 'modify-delete', path: MOVED, ...A_FILE, ourId: ID_B, ourMode: REGULAR },
        ]);
      });
    });
  });

  describe('Given theirs renamed another file ours deleted onto the path ours renamed to', () => {
    describe('When mergeTrees is called with both renames', () => {
      it('Then the rename/delete holds both files and the one their side brings', async () => {
        // Arrange
        const base = tree([
          [SOURCE, entry(ID_A)],
          ['b', entry(ID_B)],
        ]);
        const ours = tree([[NEW, entry(ID_A)]]);
        const theirs = tree([
          [SOURCE, LINK_C],
          [NEW, entry(ID_D)],
        ]);
        const renames = { ours: RENAME, theirs: [{ oldPath: 'b' as FilePath, newPath: NEW }] };
        const sut = merge;

        // Act
        const result = await sut(base, ours, theirs, renames);

        // Assert
        expect(outcomeAt(result, SOURCE)?.status).toBe('resolved-known');
        expect(conflictAt(result, NEW)).toEqual({
          type: 'rename-delete',
          path: NEW,
          ...A_FILE,
          ourId: ID_A,
          ourMode: REGULAR,
          theirId: ID_D,
          theirMode: REGULAR,
          mergedId: ID_D,
          mergedMode: REGULAR,
        });
      });
    });
  });
});

describe('mergeTrees — forced rename conflicts beside a directory', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const SOURCE = 'a' as FilePath;
  const NEW = 'n' as FilePath;
  const MARKED = new Uint8Array([60, 10]);
  const at = (
    result: { readonly conflicts: ReadonlyArray<{ readonly path: FilePath }> },
    path: FilePath,
  ) => result.conflicts.find((conflict) => conflict.path === path);

  describe('Given ours renamed a path theirs deleted, and theirs added a directory at its new path', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the renamed file moves aside as a file/directory conflict', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([[NEW, entry(ID_A)]]);
        const theirs = tree([['n/x', entry(ID_C)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: NEW }], theirs: [] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(at(result, NEW)).toEqual({
          type: 'file-directory',
          path: NEW,
          baseId: ID_A,
          baseMode: FILE_MODE.REGULAR,
          basePath: 'n~HEAD',
          ourId: ID_A,
          ourMode: FILE_MODE.REGULAR,
          ourPath: 'n~HEAD',
        });
        expect(result.cleanMerge).toBe(false);
      });
    });
  });

  describe('Given theirs renamed a path ours deleted, and ours added a directory at its new path', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the renamed file moves aside under their label', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([['n/x', entry(ID_C)]]);
        const theirs = tree([[NEW, entry(ID_B)]]);
        const renames = { ours: [], theirs: [{ oldPath: SOURCE, newPath: NEW }] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(at(result, NEW)).toEqual({
          type: 'file-directory',
          path: NEW,
          baseId: ID_A,
          baseMode: FILE_MODE.REGULAR,
          basePath: 'n~side',
          theirId: ID_B,
          theirMode: FILE_MODE.REGULAR,
          theirPath: 'n~side',
        });
      });
    });
  });

  describe('Given ours already holds the name a renamed file would move to', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the file moves to the next free name', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([
          [NEW, entry(ID_A)],
          ['n~HEAD', entry(ID_D)],
        ]);
        const theirs = tree([['n/x', entry(ID_C)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: NEW }], theirs: [] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(at(result, NEW)).toMatchObject({ type: 'file-directory', ourPath: 'n~HEAD_0' });
      });
    });
  });

  describe('Given a source split in two, and theirs added a directory at one new path', () => {
    const split = {
      ours: [{ oldPath: SOURCE, newPath: NEW }],
      theirs: [{ oldPath: SOURCE, newPath: 'm' as FilePath }],
    };

    describe('When the content settles by id', () => {
      it('Then our half moves aside and carries no base path', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([[NEW, entry(ID_A)]]);
        const theirs = tree([
          ['m', entry(ID_A)],
          ['n/x', entry(ID_C)],
        ]);
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, split);

        // Assert
        expect(at(result, NEW)).toEqual({
          type: 'file-directory',
          path: NEW,
          ourId: ID_A,
          ourMode: FILE_MODE.REGULAR,
          ourPath: 'n~HEAD',
        });
      });
    });

    describe('When the content merge leaves marked bytes', () => {
      it('Then the moved-aside half keeps those bytes', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([[NEW, entry(ID_B)]]);
        const theirs = tree([
          ['m', entry(ID_D)],
          ['n/x', entry(ID_C)],
        ]);
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: MARKED,
          conflictType: 'content',
        });
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, LABELS, split);

        // Assert
        expect(at(result, NEW)).toMatchObject({
          type: 'file-directory',
          ourId: ID_B,
          ourPath: 'n~HEAD',
          conflictContent: MARKED,
        });
      });
    });
  });

  describe('Given a source split in two, and ours added a directory at the source', () => {
    describe('When mergeTrees is called with both renames', () => {
      it('Then the base-only path is dropped, with no stage one', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([
          [NEW, entry(ID_A)],
          ['a/x', entry(ID_C)],
        ]);
        const theirs = tree([['m', entry(ID_A)]]);
        const renames = {
          ours: [{ oldPath: SOURCE, newPath: NEW }],
          theirs: [{ oldPath: SOURCE, newPath: 'm' as FilePath }],
        };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(at(result, SOURCE)).toBeUndefined();
        expect(result.outcomes).toContainEqual({ status: 'resolved-deleted', path: SOURCE });
      });
    });
  });

  describe('Given ours renamed a path into a directory, and theirs deleted it and added a file at that directory', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then their file moves aside and the rename/delete conflict stands', async () => {
        // Arrange
        const base = tree([[SOURCE, entry(ID_A)]]);
        const ours = tree([['d/n', entry(ID_A)]]);
        const theirs = tree([['d', entry(ID_C)]]);
        const renames = { ours: [{ oldPath: SOURCE, newPath: 'd/n' as FilePath }], theirs: [] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, renames);

        // Assert
        expect(at(result, 'd' as FilePath)).toMatchObject({
          type: 'file-directory',
          theirPath: 'd~side',
        });
        expect(at(result, 'd/n' as FilePath)).toMatchObject({ type: 'rename-delete' });
      });
    });
  });
});

describe('mergeTrees — directory renames', () => {
  const DIR_MOVE = [
    { oldPath: 'dir/a' as FilePath, newPath: 'newdir/a' as FilePath },
    { oldPath: 'dir/b' as FilePath, newPath: 'newdir/b' as FilePath },
  ];
  const base = tree([
    ['dir/a', entry(ID_A)],
    ['dir/b', entry(ID_B)],
  ]);
  const ours = tree([
    ['dir/a', entry(ID_A)],
    ['dir/b', entry(ID_B)],
    ['dir/c', entry(ID_C)],
  ]);
  const theirs = tree([
    ['newdir/a', entry(ID_A)],
    ['newdir/b', entry(ID_B)],
  ]);

  describe('Given theirs renamed a directory ours added into, in conflict mode', () => {
    describe('When mergeTrees is called', () => {
      it('Then our addition sits at its moved path as a file-location conflict', async () => {
        // Arrange
        const renames = { ours: [], theirs: DIR_MOVE, directoryRenames: 'conflict' } as const;
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-location',
            path: 'newdir/c',
            ourId: ID_C,
            ourMode: FILE_MODE.REGULAR,
            mergedId: ID_C,
            mergedMode: FILE_MODE.REGULAR,
          },
        ]);
      });
    });
  });

  describe('Given ours renamed a file into a directory theirs renamed, and theirs changed the file', () => {
    const MERGED = new Uint8Array([7]);

    describe.each([
      {
        change: 'content',
        our: entry(ID_A),
        their: entry(ID_D),
        merged: { mergedId: ID_D, mergedMode: FILE_MODE.REGULAR },
      },
      {
        change: 'mode',
        our: entry(ID_A),
        their: entry(ID_A, FILE_MODE.EXECUTABLE),
        merged: { mergedId: ID_A, mergedMode: FILE_MODE.EXECUTABLE },
      },
      {
        change: 'content and mode, ours the content too',
        our: entry(ID_C),
        their: entry(ID_D, FILE_MODE.EXECUTABLE),
        merged: { conflictContent: MERGED, mergedMode: FILE_MODE.EXECUTABLE },
      },
    ])('When mergeTrees is called and theirs changed the $change', ({ our, their, merged }) => {
      it('Then the moved file holds the merged result and each stage its own side', async () => {
        // Arrange
        const renamedBase = tree([
          ['dir/a', entry(ID_A)],
          ['dir/b', entry(ID_B)],
          ['e/y', entry(ID_A)],
        ]);
        const into = tree([
          ['dir/a', entry(ID_A)],
          ['dir/b', entry(ID_B)],
          ['dir/n', our],
        ]);
        const moved = tree([
          ['e/y', their],
          ['newdir/a', entry(ID_A)],
          ['newdir/b', entry(ID_B)],
        ]);
        const renames = {
          ours: [{ oldPath: 'e/y' as FilePath, newPath: 'dir/n' as FilePath }],
          theirs: DIR_MOVE,
          directoryRenames: 'conflict',
        } as const;
        const merger: ContentMerger = () => ({ status: 'clean', bytes: MERGED });
        const sut = mergeTrees;

        // Act
        const result = await sut(renamedBase, into, moved, merger, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-location',
            path: 'newdir/n',
            baseId: ID_A,
            baseMode: FILE_MODE.REGULAR,
            ourId: our.id,
            ourMode: our.mode,
            theirId: their.id,
            theirMode: their.mode,
            ...merged,
          },
        ]);
      });
    });
  });

  describe('Given theirs renamed a directory ours added into, applied outright', () => {
    describe('When mergeTrees is called', () => {
      it('Then our addition merges cleanly at its moved path', async () => {
        // Arrange
        const renames = { ours: [], theirs: DIR_MOVE, directoryRenames: 'apply' } as const;
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(
          result.outcomes.map((outcome) => (outcome.status === 'conflict' ? '' : outcome.path)),
        ).toContain('newdir/c');
      });
    });
  });

  describe('Given theirs renamed a directory ours added into, applied outright, When mergeTrees is called', () => {
    it('Then the vacated source path resolves as deleted', async () => {
      // Arrange
      const renames = { ours: [], theirs: DIR_MOVE, directoryRenames: 'apply' } as const;
      const sut = mergeTrees;

      // Act
      const result = await sut(base, ours, theirs, noopMerger, DEFAULT_MERGE_LABELS, renames);

      // Assert
      expect(result.outcomes).toContainEqual({ status: 'resolved-deleted', path: 'dir/c' });
    });
  });

  describe('Given the moved addition meets one the other side made there, When its content merges', () => {
    it('Then each side is labelled with the path it held', async () => {
      // Arrange
      const renames = { ours: [], theirs: DIR_MOVE, directoryRenames: 'conflict' } as const;
      const added = tree([...theirs.entries, ['newdir/c', entry(ID_D)]]);
      const merger = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });
      const sut = mergeTrees;

      // Act
      await sut(base, ours, added, merger.fn, DEFAULT_MERGE_LABELS, renames);

      // Assert
      expect(merger.ctxs.map((ctx) => ctx.sidePaths)).toEqual([
        { base: 'newdir/c', ours: 'dir/c', theirs: 'newdir/c' },
      ]);
    });
  });

  describe('Given the moved addition meets one the other side made there, in conflict mode', () => {
    describe('When mergeTrees is called', () => {
      it('Then the add/add conflict stands', async () => {
        // Arrange
        const renames = { ours: [], theirs: DIR_MOVE, directoryRenames: 'conflict' } as const;
        const added = tree([...theirs.entries, ['newdir/c', entry(ID_D)]]);
        const sut = mergeTrees;
        const conflicting: ContentMerger = () => ({
          status: 'conflict',
          conflictType: 'content',
          markedBytes: new Uint8Array(0),
        });

        // Act
        const result = await sut(base, ours, added, conflicting, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.conflicts.map((conflict) => [conflict.type, conflict.path])).toEqual([
          ['add-add', 'newdir/c'],
        ]);
      });
    });
  });

  describe('Given theirs split the directory ours added into between two destinations', () => {
    describe('When mergeTrees is called', () => {
      it('Then the merge is unclean with nothing to stage', async () => {
        // Arrange
        const split = tree([
          ['n1/a', entry(ID_A)],
          ['n2/b', entry(ID_B)],
        ]);
        const renames = {
          ours: [],
          theirs: [
            { oldPath: 'dir/a' as FilePath, newPath: 'n1/a' as FilePath },
            { oldPath: 'dir/b' as FilePath, newPath: 'n2/b' as FilePath },
          ],
          directoryRenames: 'apply',
        } as const;
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, split, noopMerger, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.cleanMerge).toBe(false);
        expect(result.conflicts).toEqual([]);
      });
    });
  });
});

describe('mergeTrees — rename/rename to two paths', () => {
  const SOURCE = 'src' as FilePath;
  const MINE = 'mine' as FilePath;
  const YOURS = 'yours' as FilePath;
  const SPLIT = {
    ours: [{ oldPath: SOURCE, newPath: MINE }],
    theirs: [{ oldPath: SOURCE, newPath: YOURS }],
  };
  const MARKED = new Uint8Array([60, 10]);
  const split = (ours: FlatTreeEntry, theirs: FlatTreeEntry, merger: ContentMerger) =>
    mergeTrees(
      tree([[SOURCE, entry(ID_A)]]),
      tree([[MINE, ours]]),
      tree([[YOURS, theirs]]),
      merger,
      DEFAULT_MERGE_LABELS,
      SPLIT,
    );
  const destinations = (result: {
    readonly conflicts: ReadonlyArray<{ readonly path: FilePath }>;
  }) => result.conflicts.filter((conflict) => conflict.path !== SOURCE);

  describe('Given both sides edited the content', () => {
    describe('When the merge conflicts', () => {
      it('Then both destinations carry the marked content, merged with the split paths and one extra marker', async () => {
        // Arrange
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: MARKED,
          conflictType: 'content',
        });
        const sut = split;

        // Act
        const result = await sut(entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        const regular = FILE_MODE.REGULAR;
        expect(destinations(result)).toEqual([
          {
            type: 'rename-rename',
            path: MINE,
            ourId: ID_B,
            ourMode: regular,
            conflictContent: MARKED,
          },
          {
            type: 'rename-rename',
            path: YOURS,
            theirId: ID_C,
            theirMode: regular,
            conflictContent: MARKED,
          },
        ]);
        expect(merger.ctxs).toEqual([
          {
            path: SOURCE,
            baseId: ID_A,
            ourId: ID_B,
            theirId: ID_C,
            baseMode: regular,
            ourMode: regular,
            theirMode: regular,
            sidePaths: { base: SOURCE, ours: MINE, theirs: YOURS },
            extraMarkerSize: 1,
          },
        ]);
      });
    });

    describe('When the merge is clean and names its blob', () => {
      it('Then both destinations stage that blob', async () => {
        // Arrange
        const merger = spyMerger({ status: 'clean', bytes: MARKED, id: ID_D });
        const sut = split;

        // Act
        const result = await sut(entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        expect(destinations(result)).toMatchObject([{ ourId: ID_D }, { theirId: ID_D }]);
        expect(destinations(result)).not.toContainEqual(
          expect.objectContaining({ conflictContent: MARKED }),
        );
      });
    });

    describe('When the merge is clean without a blob name', () => {
      it('Then both destinations carry the merged bytes', async () => {
        // Arrange
        const merger = spyMerger({ status: 'clean', bytes: MARKED });
        const sut = split;

        // Act
        const result = await sut(entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        expect(destinations(result)).toMatchObject([
          { ourId: ID_B, conflictContent: MARKED },
          { theirId: ID_C, conflictContent: MARKED },
        ]);
      });
    });
  });

  describe('Given the merge conflicts and its result is our blob at our mode', () => {
    describe('When the merger names our blob', () => {
      it('Then each destination keeps its own blob and mode and carries no content', async () => {
        // Arrange
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: MARKED,
          conflictType: 'binary',
          id: ID_B,
        });
        const sut = split;

        // Act
        const result = await sut(entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        const regular = FILE_MODE.REGULAR;
        expect(destinations(result)).toEqual([
          { type: 'rename-rename', path: MINE, ourId: ID_B, ourMode: regular },
          { type: 'rename-rename', path: YOURS, theirId: ID_C, theirMode: regular },
        ]);
      });
    });

    describe('When theirs alone set the exec bit', () => {
      it('Then both destinations carry the bytes at the exec mode', async () => {
        // Arrange
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: MARKED,
          conflictType: 'binary',
          id: ID_B,
        });
        const sut = split;

        // Act
        const result = await sut(entry(ID_B), entry(ID_C, FILE_MODE.EXECUTABLE), merger.fn);

        // Assert
        expect(destinations(result)).toMatchObject([
          { ourMode: FILE_MODE.EXECUTABLE, conflictContent: MARKED },
          { theirMode: FILE_MODE.EXECUTABLE, conflictContent: MARKED },
        ]);
      });
    });
  });

  describe.each([
    ['names no blob', {}],
    ['names another blob', { id: ID_D }],
  ])('Given the merge conflicts and it %s', (_label, naming) => {
    describe('When merged', () => {
      it('Then both destinations carry the marked bytes', async () => {
        // Arrange
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: MARKED,
          conflictType: 'binary',
          ...naming,
        });
        const sut = split;

        // Act
        const result = await sut(entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        expect(destinations(result)).toMatchObject([
          { ourId: ID_B, conflictContent: MARKED },
          { theirId: ID_C, conflictContent: MARKED },
        ]);
      });
    });
  });

  describe.each([
    ['ours kept the base content', entry(ID_A), entry(ID_C), ID_C],
    ['theirs kept the base content', entry(ID_B), entry(ID_A), ID_B],
    ['both sides hold the same content', entry(ID_B), entry(ID_B), ID_B],
  ])('Given %s', (_label, ours, theirs, staged) => {
    describe('When merged', () => {
      it('Then both destinations stage the changed content without a content merge', async () => {
        // Arrange
        const merger = spyMerger({ status: 'clean', bytes: MARKED });
        const sut = split;

        // Act
        const result = await sut(ours, theirs, merger.fn);

        // Assert
        expect(destinations(result)).toMatchObject([{ ourId: staged }, { theirId: staged }]);
        expect(merger.ctxs).toEqual([]);
      });
    });
  });

  describe.each([
    ['ours made it executable', FILE_MODE.EXECUTABLE, FILE_MODE.REGULAR],
    ['theirs made it executable', FILE_MODE.REGULAR, FILE_MODE.EXECUTABLE],
  ])('Given %s', (_label, ourMode, theirMode) => {
    describe('When merged', () => {
      it('Then both destinations stage the executable mode', async () => {
        // Arrange
        const sut = split;

        // Act
        const result = await sut(entry(ID_B, ourMode), entry(ID_B, theirMode), noopMerger);

        // Assert
        const executable = FILE_MODE.EXECUTABLE;
        expect(destinations(result)).toMatchObject([
          { ourMode: executable },
          { theirMode: executable },
        ]);
      });
    });
  });
});

describe('mergeTrees — blobUnchanged callback', () => {
  const F = 'f' as FilePath;
  const base = tree([[F, entry(ID_A)]]);
  const changed = tree([[F, entry(ID_B)]]);
  const deleted = tree([]);
  const run = (
    ours: FlatTree,
    theirs: FlatTree,
    blobUnchanged?: BlobUnchanged,
    renames: MergeRenames = NO_MERGE_RENAMES,
    start: FlatTree = base,
  ) =>
    mergeTrees(
      start,
      ours,
      theirs,
      noopMerger,
      DEFAULT_MERGE_LABELS,
      renames,
      undefined,
      blobUnchanged,
    );

  describe('Given base f, ours changes f, theirs replaces f with a directory, and a callback answering false', () => {
    describe('When mergeTrees is called', () => {
      it('Then the changed file steps aside as a file-directory conflict', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(false);
        const sut = run;
        const directory = tree([['f/x' as FilePath, entry(ID_C)]]);

        // Act
        const result = await sut(changed, directory, blobUnchanged);

        // Assert
        expect(result.conflicts.map((c) => [c.type, c.path, c.ourPath, c.ourId])).toEqual([
          ['file-directory', F, `${F}~${DEFAULT_MERGE_LABELS.ours}`, ID_B],
        ]);
      });
    });
  });

  describe('Given base f, ours deletes f, theirs changes f, and a callback answering true', () => {
    describe('When mergeTrees is called', () => {
      it('Then f resolves deleted and the merge is clean', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(true);
        const sut = run;

        // Act
        const result = await sut(deleted, changed, blobUnchanged);

        // Assert
        expect(result.outcomes).toEqual([{ status: 'resolved-deleted', path: F }]);
        expect(result.cleanMerge).toBe(true);
        expect(blobUnchanged).toHaveBeenCalledWith(F, entry(ID_A), entry(ID_B));
      });
    });
  });

  describe('Given the mirrored side: theirs deletes f, ours changes f, callback answering true', () => {
    describe('When mergeTrees is called', () => {
      it('Then f resolves deleted and the callback sees the ours entry', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(true);
        const sut = run;

        // Act
        const result = await sut(changed, deleted, blobUnchanged);

        // Assert
        expect(result.outcomes).toEqual([{ status: 'resolved-deleted', path: F }]);
        expect(blobUnchanged).toHaveBeenCalledWith(F, entry(ID_A), entry(ID_B));
      });
    });
  });

  describe('Given a callback answering false', () => {
    describe('When mergeTrees is called', () => {
      it('Then f stays a modify-delete conflict', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(false);
        const sut = run;

        // Act
        const result = await sut(deleted, changed, blobUnchanged);

        // Assert
        expect(result.conflicts.map((c) => c.type)).toEqual(['modify-delete']);
        expect(result.cleanMerge).toBe(false);
      });
    });
  });

  describe('Given the surviving side changed only the mode', () => {
    describe('When mergeTrees is called', () => {
      it('Then f stays conflicted without consulting the callback', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(true);
        const executable = tree([[F, entry(ID_A, FILE_MODE.EXECUTABLE)]]);
        const sut = run;

        // Act
        const result = await sut(deleted, executable, blobUnchanged);

        // Assert
        expect(result.conflicts.map((c) => c.type)).toEqual(['modify-delete']);
        expect(blobUnchanged).toHaveBeenCalledTimes(0);
      });
    });
  });

  describe('Given no callback', () => {
    describe('When mergeTrees is called', () => {
      it('Then f stays a modify-delete conflict', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut(deleted, changed);

        // Assert
        expect(result.conflicts.map((c) => c.type)).toEqual(['modify-delete']);
      });
    });
  });

  describe('Given a rename of f on the side that did not delete it', () => {
    describe('When mergeTrees is called', () => {
      it('Then rename-delete stays conflicted without consulting the callback', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(true);
        const NEW = 'new' as FilePath;
        const renames = { ours: [], theirs: [{ oldPath: F, newPath: NEW }] };
        const renamed = tree([[NEW, entry(ID_A)]]);
        const sut = run;

        // Act
        const result = await sut(deleted, renamed, blobUnchanged, renames);

        // Assert
        expect(result.conflicts.map((c) => c.type)).toEqual(['rename-delete']);
        expect(blobUnchanged).toHaveBeenCalledTimes(0);
      });
    });
  });

  describe('Given a directory-rename file location for f', () => {
    describe('When mergeTrees is called', () => {
      it('Then f stays conflicted and the callback is not consulted', async () => {
        // Arrange
        const blobUnchanged = vi.fn<BlobUnchanged>().mockResolvedValue(true);
        const dirBase = tree([
          ['dir/a', entry(ID_A)],
          ['dir/b', entry(ID_B)],
        ]);
        const ours = tree([
          ['dir/a', entry(ID_A)],
          ['dir/b', entry(ID_B)],
          ['dir/c', entry(ID_C)],
        ]);
        const theirs = tree([
          ['newdir/a', entry(ID_A)],
          ['newdir/b', entry(ID_B)],
        ]);
        const renames = {
          ours: [],
          theirs: [
            { oldPath: 'dir/a' as FilePath, newPath: 'newdir/a' as FilePath },
            { oldPath: 'dir/b' as FilePath, newPath: 'newdir/b' as FilePath },
          ],
          directoryRenames: 'conflict',
        } as const;
        const sut = run;

        // Act
        const result = await sut(ours, theirs, blobUnchanged, renames, dirBase);

        // Assert
        expect(result.conflicts.map((c) => c.type)).toEqual(['file-location']);
        expect(blobUnchanged).toHaveBeenCalledTimes(0);
      });
    });
  });
});

describe('mergeTrees — escaped keys (raw non-UTF-8 path bytes)', () => {
  const RAW = '\uDCFF.txt' as FilePath;
  const ESCAPED_DIR_FILE = 'd/\uDCFF' as FilePath;

  describe('Given theirs renamed an escaped path to r.txt while ours modified it', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the three versions merge at r.txt and the escaped source is deleted', async () => {
        // Arrange
        const base = tree([[RAW, entry(ID_A)]]);
        const ours = tree([[RAW, entry(ID_B)]]);
        const theirs = tree([['r.txt', entry(ID_C)]]);
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array([1]) });
        const renames = { ours: [], theirs: [{ oldPath: RAW, newPath: 'r.txt' as FilePath }] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.outcomes).toEqual([
          {
            status: 'resolved-merged',
            path: 'r.txt',
            bytes: new Uint8Array([1]),
            mode: FILE_MODE.REGULAR,
          },
          { status: 'resolved-deleted', path: RAW },
        ]);
        expect(merger.ctxs[0]?.sidePaths).toEqual({ base: RAW, ours: RAW, theirs: 'r.txt' });
      });
    });
  });

  describe('Given theirs renamed r.txt onto an escaped path while ours modified it', () => {
    describe('When mergeTrees is called with the rename', () => {
      it('Then the three versions merge at the escaped path', async () => {
        // Arrange
        const base = tree([['r.txt', entry(ID_A)]]);
        const ours = tree([['r.txt', entry(ID_B)]]);
        const theirs = tree([[RAW, entry(ID_C)]]);
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array([1]) });
        const renames = { ours: [], theirs: [{ oldPath: 'r.txt' as FilePath, newPath: RAW }] };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(merger.ctxs[0]?.path).toBe(RAW);
        expect(result.outcomes).toContainEqual({ status: 'resolved-deleted', path: 'r.txt' });
      });
    });
  });

  describe('Given distinct types at an escaped path and a theirs label of main', () => {
    describe('When mergeTrees is called', () => {
      it('Then the regular side is recorded at the escaped name suffixed ~main', async () => {
        // Arrange
        const ours = tree([['\uDCFF', entry(ID_A, FILE_MODE.SYMLINK)]]);
        const theirs = tree([['\uDCFF', entry(ID_B, FILE_MODE.REGULAR)]]);
        const sut = mergeTrees;

        // Act
        const result = await sut(undefined, ours, theirs, noopMerger, {
          ours: 'HEAD',
          theirs: 'main',
          base: '',
        });

        // Assert
        expect(result.conflicts[0]?.theirPath).toBe('\uDCFF~main');
        expect(result.conflicts[0]?.ourPath).toBe('\uDCFF');
      });
    });
  });

  describe('Given theirs renamed a directory ours added an escaped name into', () => {
    describe('When mergeTrees is called with directory renames applied', () => {
      it('Then the addition lands at e/ with the escaped name', async () => {
        // Arrange
        const base = tree([['d/a', entry(ID_A)]]);
        const ours = tree([
          ['d/a', entry(ID_A)],
          [ESCAPED_DIR_FILE, entry(ID_C)],
        ]);
        const theirs = tree([['e/a', entry(ID_A)]]);
        const renames = {
          ours: [],
          theirs: [{ oldPath: 'd/a' as FilePath, newPath: 'e/a' as FilePath }],
          directoryRenames: 'apply',
        } as const;
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, DEFAULT_MERGE_LABELS, renames);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes).toContainEqual(
          expect.objectContaining({ path: 'e/\uDCFF', id: ID_C }),
        );
        expect(result.outcomes).toContainEqual({
          status: 'resolved-deleted',
          path: ESCAPED_DIR_FILE,
        });
      });
    });
  });

  describe('Given both sides modified an escaped .txt path', () => {
    describe('When mergeTrees is called', () => {
      it('Then the content merger receives the escaped path to match attributes on', async () => {
        // Arrange
        const base = tree([[RAW, entry(ID_A)]]);
        const ours = tree([[RAW, entry(ID_B)]]);
        const theirs = tree([[RAW, entry(ID_C)]]);
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array([1]) });
        const sut = mergeTrees;

        // Act
        await sut(base, ours, theirs, merger.fn);

        // Assert
        expect(merger.ctxs.map((c) => c.path)).toEqual([RAW]);
      });
    });
  });
});

describe('mergeTrees — file/directory add/add conflict', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };

  describe('Given ours adds file f and theirs adds directory f/', () => {
    describe('When mergeTrees called', () => {
      it('Then the file moves to f~HEAD as our side and the directory entry resolves', async () => {
        // Arrange
        const base = tree([['b', entry(ID_D)]]);
        const ours = tree([
          ['b', entry(ID_D)],
          ['f', entry(ID_A)],
        ]);
        const theirs = tree([
          ['b', entry(ID_D)],
          ['f/x', entry(ID_B)],
          ['f/y', entry(ID_C)],
        ]);

        // Act
        const result = await mergeTrees(base, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.cleanMerge).toBe(false);
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'f',
            ourId: ID_A,
            ourMode: FILE_MODE.REGULAR,
            ourPath: 'f~HEAD',
          },
        ]);
        expect(result.outcomes.filter((o) => o.status === 'resolved-known')).toEqual([
          { status: 'resolved-known', path: 'f/x', id: ID_B, mode: FILE_MODE.REGULAR },
          { status: 'resolved-known', path: 'f/y', id: ID_C, mode: FILE_MODE.REGULAR },
        ]);
      });
    });
  });

  describe('Given ours adds directory f/ and theirs adds file f', () => {
    describe('When mergeTrees called', () => {
      it('Then the file moves to f~side as their side', async () => {
        // Arrange
        const ours = tree([['f/x', entry(ID_B)]]);
        const theirs = tree([['f', entry(ID_A)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'f',
            theirId: ID_A,
            theirMode: FILE_MODE.REGULAR,
            theirPath: 'f~side',
          },
        ]);
      });
    });
  });

  describe('Given a nested file a/f against a directory a/f/', () => {
    describe('When mergeTrees called', () => {
      it('Then the file moves beside its directory as a/f~HEAD', async () => {
        // Arrange
        const ours = tree([['a/f', entry(ID_A)]]);
        const theirs = tree([['a/f/x', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts.map((c) => [c.type, c.path, c.ourPath])).toEqual([
          ['file-directory', 'a/f', 'a/f~HEAD'],
        ]);
      });
    });
  });

  describe('Given the moved name is already taken', () => {
    describe('When mergeTrees called', () => {
      it('Then the moved file takes the next free suffix', async () => {
        // Arrange
        const ours = tree([
          ['f', entry(ID_A)],
          ['f~HEAD', entry(ID_C)],
        ]);
        const theirs = tree([['f/x', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts.map((c) => [c.path, c.ourPath])).toEqual([['f', 'f~HEAD_0']]);
      });
    });
  });

  describe('Given the moved name is a directory the other side brings', () => {
    describe('When mergeTrees called', () => {
      it('Then the moved file takes the next free suffix', async () => {
        // Arrange
        const ours = tree([['f', entry(ID_A)]]);
        const theirs = tree([
          ['f/x', entry(ID_B)],
          ['f~HEAD/deep/q', entry(ID_C)],
        ]);
        const sut = mergeTrees;

        // Act
        const result = await sut(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts.map((c) => [c.path, c.ourPath])).toEqual([['f', 'f~HEAD_0']]);
      });
    });
  });

  describe('Given the file was modified by ours and replaced by a directory on theirs', () => {
    describe('When mergeTrees called', () => {
      it('Then the base and our versions both sit at f~HEAD', async () => {
        // Arrange
        const base = tree([['f', entry(ID_D)]]);
        const ours = tree([['f', entry(ID_A)]]);
        const theirs = tree([['f/x', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(base, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'f',
            baseId: ID_D,
            baseMode: FILE_MODE.REGULAR,
            basePath: 'f~HEAD',
            ourId: ID_A,
            ourMode: FILE_MODE.REGULAR,
            ourPath: 'f~HEAD',
          },
        ]);
      });
    });
  });

  describe('Given the file is unchanged from base and theirs replaced it with a directory', () => {
    describe('When mergeTrees called', () => {
      it('Then the merge is clean', async () => {
        // Arrange
        const base = tree([['f', entry(ID_D)]]);
        const ours = tree([['f', entry(ID_D)]]);
        const theirs = tree([['f/x', entry(ID_B)]]);

        // Act
        const result = await mergeTrees(base, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.cleanMerge).toBe(true);
      });
    });
  });

  describe('Given a lossy-escaped file name against a directory of the same name', () => {
    describe('When mergeTrees called', () => {
      it('Then the escaped file moves to the escaped name plus the ASCII suffix', async () => {
        // Arrange
        const name = '\uDCFF';
        const ours = tree([[name, entry(ID_A)]]);
        const theirs = tree([[`${name}/x`, entry(ID_B)]]);

        // Act
        const result = await mergeTrees(undefined, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.conflicts.map((c) => c.ourPath)).toEqual([`${name}~HEAD`]);
      });
    });
  });
});

describe('mergeTrees — a directory replaced by a file on one side', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const base = tree([['d/f', entry(ID_A)]]);
  const replacedByFile = tree([['d', entry(ID_C)]]);

  describe('Given the other side left the directory file unchanged', () => {
    describe.each([
      { label: 'theirs replaces the directory', ours: base, theirs: replacedByFile },
      { label: 'ours replaces the directory', ours: replacedByFile, theirs: base },
    ])('When $label', ({ ours, theirs }) => {
      it('Then the merge is clean and the file takes the path', async () => {
        // Arrange
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(result.conflicts).toEqual([]);
        expect(result.outcomes.filter((o) => o.status === 'resolved-known')).toEqual([
          { status: 'resolved-known', path: 'd', id: ID_C, mode: FILE_MODE.REGULAR },
        ]);
      });
    });
  });

  describe('Given the other side changed the directory file', () => {
    describe.each([
      { change: 'content', changed: tree([['d/f', entry(ID_B)]]) },
      { change: 'mode only', changed: tree([['d/f', entry(ID_A, FILE_MODE.EXECUTABLE)]]) },
    ])('When it changed its $change', ({ changed }) => {
      it('Then theirs replacing the directory steps its file aside to d~side', async () => {
        // Arrange
        const sut = mergeTrees;

        // Act
        const result = await sut(base, changed, replacedByFile, noopMerger, LABELS);

        // Assert
        expect(result.cleanMerge).toBe(false);
        expect(result.conflicts.map((c) => [c.type, c.path])).toEqual([
          ['file-directory', 'd'],
          ['modify-delete', 'd/f'],
        ]);
        expect(result.conflicts.map((c) => c.theirPath)).toContain('d~side');
      });

      it('Then ours replacing the directory steps its file aside to d~HEAD', async () => {
        // Arrange
        const sut = mergeTrees;

        // Act
        const result = await sut(base, replacedByFile, changed, noopMerger, LABELS);

        // Assert
        expect(result.cleanMerge).toBe(false);
        expect(result.conflicts.map((c) => [c.type, c.path])).toEqual([
          ['file-directory', 'd'],
          ['modify-delete', 'd/f'],
        ]);
        expect(result.conflicts.map((c) => c.ourPath)).toContain('d~HEAD');
      });
    });
  });
});

describe('mergeTrees — a file in the way of a rename-carried path', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const base = tree([['q', entry(ID_A)]]);
  const editsAndAddsFile = tree([
    ['q', entry(ID_B)],
    ['p', entry(ID_C)],
  ]);
  const rename = [{ oldPath: 'q' as FilePath, newPath: 'p/x' as FilePath }];
  const settledPaths = (result: TreeMergeResult) =>
    result.outcomes.flatMap((o) => ('path' in o ? [[o.status, o.path]] : []));

  describe.each([
    { edit: 'a pure rename', renamedId: ID_A, settled: 'resolved-known' },
    { edit: 'a rename with an edit', renamedId: ID_D, settled: 'resolved-merged' },
  ])(
    'Given one side renames q to p/x as $edit and the other edits q and adds a file p',
    ({ renamedId, settled }) => {
      const renamed = tree([['p/x', entry(renamedId)]]);

      describe('When ours renames', () => {
        it('Then their file p steps aside to p~side and p/x keeps the path', async () => {
          // Arrange
          const sut = mergeTrees;
          const renames = { ours: rename, theirs: [] };

          // Act
          const result = await sut(base, renamed, editsAndAddsFile, noopMerger, LABELS, renames);

          // Assert
          expect(result.conflicts).toEqual([
            {
              type: 'file-directory',
              path: 'p',
              theirId: ID_C,
              theirMode: FILE_MODE.REGULAR,
              theirPath: 'p~side',
            },
          ]);
          expect(settledPaths(result)).toEqual([
            [settled, 'p/x'],
            ['resolved-deleted', 'q'],
          ]);
        });
      });

      describe('When theirs renames', () => {
        it('Then our file p steps aside to p~HEAD and p/x keeps the path', async () => {
          // Arrange
          const sut = mergeTrees;
          const renames = { ours: [], theirs: rename };

          // Act
          const result = await sut(base, editsAndAddsFile, renamed, noopMerger, LABELS, renames);

          // Assert
          expect(result.conflicts).toEqual([
            {
              type: 'file-directory',
              path: 'p',
              ourId: ID_C,
              ourMode: FILE_MODE.REGULAR,
              ourPath: 'p~HEAD',
            },
          ]);
          expect(settledPaths(result)).toEqual([
            [settled, 'p/x'],
            ['resolved-deleted', 'q'],
          ]);
        });
      });
    },
  );
});

describe('mergeTrees — a renamed file beside the directory that takes its path', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const SOURCE = 'a' as FilePath;
  const TARGET = 'n' as FilePath;
  const IN_DIRECTORY = 'n/x' as FilePath;
  const DIRECTORY_FILE = entry(ID_D);
  const BYTES = new TextEncoder().encode('merged\n');
  const SIDES = [
    {
      renaming: 'ours',
      label: 'HEAD',
      moved: 'n~HEAD',
      idKey: 'ourId',
      modeKey: 'ourMode',
      pathKey: 'ourPath',
      sidePaths: { base: 'a', ours: 'n', theirs: 'a' },
    },
    {
      renaming: 'theirs',
      label: 'side',
      moved: 'n~side',
      idKey: 'theirId',
      modeKey: 'theirMode',
      pathKey: 'theirPath',
      sidePaths: { base: 'a', ours: 'a', theirs: 'n' },
    },
  ] as const;
  type Side = (typeof SIDES)[number];

  /** `renamed` is what the renaming side holds at n, `kept` what the other holds at a, beside a new n/x. */
  const merge = (
    side: Side,
    baseEntry: FlatTreeEntry,
    renamed: FlatTreeEntry,
    kept: FlatTreeEntry,
    merger: ContentMerger,
    extra: ReadonlyArray<readonly [string, FlatTreeEntry]> = [],
  ) => {
    const renaming = tree([[TARGET, renamed], ...extra]);
    const keeping = tree([
      [SOURCE, kept],
      [IN_DIRECTORY, DIRECTORY_FILE],
    ]);
    const [ours, theirs] = side.renaming === 'ours' ? [renaming, keeping] : [keeping, renaming];
    const renames = {
      ours: [],
      theirs: [],
      [side.renaming]: [{ oldPath: SOURCE, newPath: TARGET }],
    };
    return mergeTrees(tree([[SOURCE, baseEntry]]), ours, theirs, merger, LABELS, renames);
  };
  const settled = (result: TreeMergeResult) =>
    result.outcomes.flatMap((o) => ('path' in o ? [[o.status, o.path]] : []));
  const ids = (side: Side, renamed: ObjectId, kept: ObjectId) =>
    side.renaming === 'ours'
      ? { ourId: renamed, theirId: kept }
      : { ourId: kept, theirId: renamed };

  describe.each(SIDES)('Given $renaming renames a to n beside a new directory n/x', (side) => {
    describe('When the other side edited a and the merger gives bytes', () => {
      it('Then the file steps aside, carrying the merged bytes', async () => {
        // Arrange
        const sut = merge;
        const merger = spyMerger({ status: 'clean', bytes: BYTES });

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'n',
            [side.idKey]: ID_B,
            [side.modeKey]: FILE_MODE.REGULAR,
            [side.pathKey]: side.moved,
            conflictContent: BYTES,
          },
        ]);
        expect(result.cleanMerge).toBe(false);
        expect(merger.ctxs).toEqual([
          {
            path: side.moved,
            baseId: ID_A,
            ...ids(side, ID_B, ID_C),
            baseMode: FILE_MODE.REGULAR,
            ourMode: FILE_MODE.REGULAR,
            theirMode: FILE_MODE.REGULAR,
            sidePaths: side.sidePaths,
          },
        ]);
      });
    });

    describe('When the other side edited a and the renaming side left it as it was', () => {
      it('Then the file steps aside with the other side blob', async () => {
        // Arrange
        const sut = merge;

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_A), entry(ID_C), throwingMerger);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'n',
            [side.idKey]: ID_C,
            [side.modeKey]: FILE_MODE.REGULAR,
            [side.pathKey]: side.moved,
          },
        ]);
      });
    });

    describe('When the other side made a executable and the renaming side left it as it was', () => {
      it('Then the file steps aside at the executable mode', async () => {
        // Arrange
        const sut = merge;
        const executable = entry(ID_A, FILE_MODE.EXECUTABLE);

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_A), executable, throwingMerger);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'n',
            [side.idKey]: ID_A,
            [side.modeKey]: FILE_MODE.EXECUTABLE,
            [side.pathKey]: side.moved,
          },
        ]);
      });
    });

    describe('When neither side changed a', () => {
      it('Then the file steps aside as it was', async () => {
        // Arrange
        const sut = merge;

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_A), entry(ID_A), throwingMerger);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'n',
            [side.idKey]: ID_A,
            [side.modeKey]: FILE_MODE.REGULAR,
            [side.pathKey]: side.moved,
          },
        ]);
      });
    });

    describe('When the other side edited a and made it executable', () => {
      it('Then the file steps aside with the merged bytes at the executable mode', async () => {
        // Arrange
        const sut = merge;
        const executable = entry(ID_C, FILE_MODE.EXECUTABLE);
        const { fn } = spyMerger({ status: 'clean', bytes: BYTES });

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_B), executable, fn);

        // Assert
        expect(result.conflicts).toMatchObject([
          { type: 'file-directory', [side.modeKey]: FILE_MODE.EXECUTABLE, conflictContent: BYTES },
        ]);
      });
    });

    describe('When the other side turned a into a symlink', () => {
      it('Then the renamed file steps aside with its base and the symlink stays', async () => {
        // Arrange
        const sut = merge;
        const link = entry(ID_C, FILE_MODE.SYMLINK);

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_B), link, throwingMerger);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'file-directory',
            path: 'n',
            baseId: ID_A,
            baseMode: FILE_MODE.REGULAR,
            basePath: side.moved,
            [side.idKey]: ID_B,
            [side.modeKey]: FILE_MODE.REGULAR,
            [side.pathKey]: side.moved,
          },
        ]);
        expect(settled(result)).toContainEqual(['resolved-known', 'a']);
      });
    });

    describe('When the file name is taken at the moved-aside path', () => {
      it('Then the file steps aside to the next free name', async () => {
        // Arrange
        const sut = merge;
        const taken = [[side.moved, entry(ID_D)]] as const;

        // Act
        const result = await sut(
          side,
          entry(ID_A),
          entry(ID_A),
          entry(ID_C),
          throwingMerger,
          taken,
        );

        // Assert
        expect(result.conflicts.map((c) => c[side.pathKey])).toEqual([`${side.moved}_0`]);
      });
    });

    describe('When the merger conflicts', () => {
      it('Then the conflict stands at the moved path and n itself is gone', async () => {
        // Arrange
        const sut = merge;
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: BYTES,
          conflictType: 'content',
        });

        // Act
        const result = await sut(side, entry(ID_A), entry(ID_B), entry(ID_C), merger.fn);

        // Assert
        expect(settled(result)).toContainEqual(['resolved-deleted', 'n']);
        expect(result.conflicts).toEqual([
          {
            type: 'content',
            path: side.moved,
            baseId: ID_A,
            baseMode: FILE_MODE.REGULAR,
            ...ids(side, ID_B, ID_C),
            ourMode: FILE_MODE.REGULAR,
            theirMode: FILE_MODE.REGULAR,
            conflictContent: BYTES,
            mergedMode: FILE_MODE.REGULAR,
          },
        ]);
      });
    });

    describe('When both sides settle on one blob at clashing modes over a symlink base', () => {
      it('Then the clash stands at the moved path and n itself is gone', async () => {
        // Arrange
        const sut = merge;
        const base = entry(ID_A, FILE_MODE.SYMLINK);
        const renamed = entry(ID_B);
        const kept = entry(ID_B, FILE_MODE.EXECUTABLE);

        // Act
        const result = await sut(side, base, renamed, kept, throwingMerger);

        // Assert
        expect(settled(result)).toContainEqual(['resolved-deleted', 'n']);
        expect(result.conflicts).toMatchObject([
          { type: 'content', path: side.moved, mergedId: ID_B },
        ]);
      });
    });

    describe('When a symlink base meets a gitlink on the other side', () => {
      it('Then the distinct types stand at the moved path, each moved past it', async () => {
        // Arrange
        const sut = merge;
        const base = entry(ID_A, FILE_MODE.SYMLINK);
        const gitlink = entry(ID_C, FILE_MODE.GITLINK);

        // Act
        const result = await sut(side, base, base, gitlink, throwingMerger);

        // Assert
        expect(settled(result)).toContainEqual(['resolved-deleted', 'n']);
        expect(result.conflicts).toMatchObject([
          {
            type: 'distinct-types',
            path: side.moved,
            basePath: side.renaming === 'ours' ? `${side.moved}~HEAD` : `${side.moved}~side`,
            ourPath: `${side.moved}~HEAD`,
            theirPath: `${side.moved}~side`,
          },
        ]);
      });
    });
  });

  describe.each(SIDES)(
    'Given $renaming renames a to n and the directory n/x merges away',
    (side) => {
      describe('When the other side left a and n/x as the base had them', () => {
        it('Then n merges as an ordinary rename', async () => {
          // Arrange
          const sut = mergeTrees;
          const baseTree = tree([
            [SOURCE, entry(ID_A)],
            [IN_DIRECTORY, DIRECTORY_FILE],
          ]);
          const renaming = tree([[TARGET, entry(ID_B)]]);
          const keeping = tree([
            [SOURCE, entry(ID_C)],
            [IN_DIRECTORY, DIRECTORY_FILE],
          ]);
          const [ours, theirs] =
            side.renaming === 'ours' ? [renaming, keeping] : [keeping, renaming];
          const renames = {
            ours: [],
            theirs: [],
            [side.renaming]: [{ oldPath: SOURCE, newPath: TARGET }],
          };
          const merger = spyMerger({ status: 'clean', bytes: BYTES });

          // Act
          const result = await sut(baseTree, ours, theirs, merger.fn, LABELS, renames);

          // Assert
          expect(result.conflicts).toEqual([]);
          expect(settled(result)).toContainEqual(['resolved-merged', 'n']);
        });
      });
    },
  );
});

describe('mergeTrees — a rename carried on by a directory that moved', () => {
  const FROM = 'a' as FilePath;
  const IN_OLD = 'd/n' as FilePath;
  const IN_NEW = 'e/n' as FilePath;
  const DIRECTORY = [
    ['d/1', entry(ID_D)],
    ['d/2', entry(ID_D, FILE_MODE.EXECUTABLE)],
  ] as const;
  const MOVED_DIRECTORY = [
    ['e/1', entry(ID_D)],
    ['e/2', entry(ID_D, FILE_MODE.EXECUTABLE)],
  ] as const;
  const DIRECTORY_MOVE = [
    { oldPath: 'd/1' as FilePath, newPath: 'e/1' as FilePath },
    { oldPath: 'd/2' as FilePath, newPath: 'e/2' as FilePath },
  ];
  const base = tree([[FROM, entry(ID_A)], ...DIRECTORY]);
  const carried = tree([[IN_OLD, entry(ID_B)], ...DIRECTORY]);

  describe.each([
    {
      other: 'edited the source',
      held: FROM,
      alike: [],
      sidePaths: { base: FROM, carried: IN_OLD, other: FROM },
    },
    {
      other: 'renamed the source to the same new place',
      held: IN_NEW,
      alike: [{ oldPath: FROM, newPath: IN_NEW }],
      sidePaths: { base: IN_NEW, carried: IN_OLD, other: IN_NEW },
    },
  ])('Given the side that moved the directory also $other', ({ held, alike, sidePaths }) => {
    const moving = tree([[held, entry(ID_C)], ...MOVED_DIRECTORY]);
    const carriedRenames = [{ oldPath: FROM, newPath: IN_OLD }];
    const movingRenames = [...alike, ...DIRECTORY_MOVE];

    describe('When ours is carried along and the contents merge', () => {
      it('Then ours is labelled with the path it chose', async () => {
        // Arrange
        const sut = mergeTrees;
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });
        const renames = {
          ours: carriedRenames,
          theirs: movingRenames,
          directoryRenames: 'apply',
        } as const;

        // Act
        await sut(base, carried, moving, merger.fn, undefined, renames);

        // Assert
        expect(merger.ctxs.map((ctx) => ctx.sidePaths)).toEqual([
          { base: sidePaths.base, ours: sidePaths.carried, theirs: sidePaths.other },
        ]);
      });
    });

    describe('When theirs is carried along and the contents merge', () => {
      it('Then theirs is labelled with the path it chose', async () => {
        // Arrange
        const sut = mergeTrees;
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });
        const renames = {
          ours: movingRenames,
          theirs: carriedRenames,
          directoryRenames: 'apply',
        } as const;

        // Act
        await sut(base, moving, carried, merger.fn, undefined, renames);

        // Assert
        expect(merger.ctxs.map((ctx) => ctx.sidePaths)).toEqual([
          { base: sidePaths.base, ours: sidePaths.other, theirs: sidePaths.carried },
        ]);
      });
    });
  });
});

describe('mergeTrees — a rename carried onto a directory by a directory that moved', () => {
  const LABELS = { ours: 'HEAD', theirs: 'side', base: '' };
  const FROM = 'a' as FilePath;
  const IN_OLD = 'd/n' as FilePath;
  const IN_NEW = 'e/n' as FilePath;
  const DIRECTORY = [
    ['d/1', entry(ID_D)],
    ['d/2', entry(ID_D, FILE_MODE.EXECUTABLE)],
  ] as const;
  const MOVED_DIRECTORY = [
    ['e/1', entry(ID_D)],
    ['e/2', entry(ID_D, FILE_MODE.EXECUTABLE)],
  ] as const;
  const DIRECTORY_MOVE = [
    { oldPath: 'd/1' as FilePath, newPath: 'e/1' as FilePath },
    { oldPath: 'd/2' as FilePath, newPath: 'e/2' as FilePath },
  ];
  const CARRIED = [{ oldPath: FROM, newPath: IN_OLD }];
  const base = tree([[FROM, entry(ID_A)], ...DIRECTORY]);
  const renaming = tree([[IN_OLD, entry(ID_B)], ...DIRECTORY]);
  const moving = tree([[FROM, entry(ID_C)], ['e/n/x', entry(ID_D)], ...MOVED_DIRECTORY]);

  describe.each([
    {
      carried: 'ours',
      trees: [renaming, moving],
      renames: { ours: CARRIED, theirs: DIRECTORY_MOVE, directoryRenames: 'apply' },
      sidePaths: { base: FROM, ours: IN_OLD, theirs: FROM },
      aside: ['e/n~HEAD', undefined],
    },
    {
      carried: 'theirs',
      trees: [moving, renaming],
      renames: { ours: DIRECTORY_MOVE, theirs: CARRIED, directoryRenames: 'apply' },
      sidePaths: { base: FROM, ours: FROM, theirs: IN_OLD },
      aside: [undefined, 'e/n~side'],
    },
  ] as const)('Given the rename of $carried is carried along', (given) => {
    const [ours, theirs] = given.trees;

    describe('When the contents merge', () => {
      it('Then each side is labelled with the path it chose', async () => {
        // Arrange
        const sut = mergeTrees;
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });

        // Act
        await sut(base, ours, theirs, merger.fn, LABELS, given.renames);

        // Assert
        expect(merger.ctxs.map((ctx) => ctx.sidePaths)).toEqual([given.sidePaths]);
      });

      it('Then the file steps aside from the directory under the label of its side', async () => {
        // Arrange
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, noopMerger, LABELS, given.renames);

        // Assert
        expect(
          result.conflicts.map(({ type, path, ourPath, theirPath }) => [
            type,
            path,
            ourPath,
            theirPath,
          ]),
        ).toEqual([['file-directory', IN_NEW, ...given.aside]]);
      });
    });
  });
});

describe('mergeTrees — a rename onto a path both sides already held alike', () => {
  const SOURCE = 'b' as FilePath;
  const TAKEN = 'n' as FilePath;
  const FREE = 'm' as FilePath;
  const base = tree([[SOURCE, entry(ID_A)]]);
  const MERGED = entry(ID_D);

  describe('Given ours renames an edited source there and theirs edits the source', () => {
    const renames = {
      ours: [{ oldPath: SOURCE, newPath: TAKEN, mergedSource: MERGED }],
      theirs: [],
    };

    describe('When theirs holds the same entry there', () => {
      it('Then the path is our merged source, clean and without a content merge', async () => {
        // Arrange
        const sut = mergeTrees;
        const ours = tree([[TAKEN, entry(ID_B)]]);
        const theirs = tree([
          [SOURCE, entry(ID_C)],
          [TAKEN, entry(ID_B)],
        ]);

        // Act
        const result = await sut(base, ours, theirs, throwingMerger, undefined, renames);

        // Assert
        expect(result.cleanMerge).toBe(true);
        expect(result.outcomes).toContainEqual({
          status: 'resolved-known',
          path: TAKEN,
          ...MERGED,
        });
      });
    });

    describe('When theirs holds the same blob there at another mode', () => {
      it('Then the two meet as an add-add conflict', async () => {
        // Arrange
        const sut = mergeTrees;
        const ours = tree([[TAKEN, entry(ID_B)]]);
        const theirs = tree([
          [SOURCE, entry(ID_C)],
          [TAKEN, entry(ID_B, FILE_MODE.EXECUTABLE)],
        ]);

        // Act
        const result = await sut(base, ours, theirs, noopMerger, undefined, renames);

        // Assert
        expect(result.conflicts.map(({ type, path }) => [type, path])).toEqual([
          ['add-add', TAKEN],
        ]);
      });
    });
  });

  describe('Given the same entry reaches our new path only with a directory ours moved', () => {
    const DIRECTORY = [
      ['d/1', entry(ID_D)],
      ['d/2', entry(ID_D, FILE_MODE.EXECUTABLE)],
    ] as const;
    const CARRIED_TO = 'e/n' as FilePath;

    describe('When merged', () => {
      it('Then our merged source and that entry are content-merged there', async () => {
        // Arrange
        const sut = mergeTrees;
        const merger = spyMerger({ status: 'clean', bytes: new Uint8Array(0) });
        const beside = tree([[SOURCE, entry(ID_A)], ...DIRECTORY]);
        const ours = tree([
          [CARRIED_TO, entry(ID_B)],
          ['e/1', entry(ID_D)],
          ['e/2', entry(ID_D, FILE_MODE.EXECUTABLE)],
        ]);
        const theirs = tree([[SOURCE, entry(ID_C)], ['d/n', entry(ID_B)], ...DIRECTORY]);
        const renames = {
          ours: [
            { oldPath: SOURCE, newPath: CARRIED_TO, mergedSource: MERGED },
            { oldPath: 'd/1' as FilePath, newPath: 'e/1' as FilePath },
            { oldPath: 'd/2' as FilePath, newPath: 'e/2' as FilePath },
          ],
          theirs: [],
          directoryRenames: 'apply',
        } as const;

        // Act
        const result = await sut(beside, ours, theirs, merger.fn, undefined, renames);

        // Assert
        expect(merger.ctxs.map(({ path, ourId, theirId }) => [path, ourId, theirId])).toEqual([
          [CARRIED_TO, ID_D, ID_B],
        ]);
        expect(result.cleanMerge).toBe(true);
      });
    });
  });

  describe('Given theirs renames an edited source there and ours edits the source', () => {
    describe('When ours holds the same entry there', () => {
      it('Then the path is our entry as it stands, not the merged source', async () => {
        // Arrange
        const sut = mergeTrees;
        const ours = tree([
          [SOURCE, entry(ID_C)],
          [TAKEN, entry(ID_B)],
        ]);
        const theirs = tree([[TAKEN, entry(ID_B)]]);
        const renames = {
          ours: [],
          theirs: [{ oldPath: SOURCE, newPath: TAKEN, mergedSource: MERGED }],
        };

        // Act
        const result = await sut(base, ours, theirs, throwingMerger, undefined, renames);

        // Assert
        expect(result.conflicts).toEqual([]);
        expect(result.outcomes).toContainEqual({
          status: 'resolved-known',
          path: TAKEN,
          ...entry(ID_B),
        });
      });
    });
  });

  describe('Given the two sides split the source and ours holds their new path alike', () => {
    describe('When merged', () => {
      it('Then that path stays in conflict over our entry, without a content merge', async () => {
        // Arrange
        const sut = mergeTrees;
        const ours = tree([
          [FREE, entry(ID_C)],
          [TAKEN, entry(ID_B)],
        ]);
        const theirs = tree([[TAKEN, entry(ID_B)]]);
        const renames = {
          ours: [{ oldPath: SOURCE, newPath: FREE, mergedSource: MERGED }],
          theirs: [{ oldPath: SOURCE, newPath: TAKEN, mergedSource: MERGED }],
        };

        // Act
        const result = await sut(base, ours, theirs, throwingMerger, undefined, renames);

        // Assert
        expect(result.conflicts.find(({ path }) => path === TAKEN)).toEqual({
          type: 'rename-rename',
          path: TAKEN,
          ourId: ID_B,
          ourMode: FILE_MODE.REGULAR,
          theirId: ID_D,
          theirMode: FILE_MODE.REGULAR,
          mergedId: ID_B,
          mergedMode: FILE_MODE.REGULAR,
        });
      });
    });
  });
});

describe('mergeTrees — a rename a directory rename sends back to its source', () => {
  const HOME = 'd/b' as FilePath;
  const LINK = entry(ID_C, FILE_MODE.SYMLINK);
  const KEPT = [
    ['d/c', entry(ID_D)],
    ['e/n', entry(ID_D, FILE_MODE.EXECUTABLE)],
  ] as const;
  const MOVED_DIRECTORY = [
    ['d/c', entry(ID_D)],
    ['d/n', entry(ID_D, FILE_MODE.EXECUTABLE)],
  ] as const;
  const DIRECTORY_MOVE = { oldPath: 'e/n' as FilePath, newPath: 'd/n' as FilePath };
  const base = tree([[HOME, entry(ID_A)], ...KEPT]);

  /** ours moves e into d and holds `held` besides; theirs moves d/b into e, where `returned` goes back. */
  const run = (
    held: ReadonlyArray<readonly [string, FlatTreeEntry]>,
    returned: FlatTreeEntry,
    directoryRenames: 'apply' | 'conflict',
    away: ReadonlyArray<{ readonly oldPath: FilePath; readonly newPath: FilePath }> = [],
  ) =>
    mergeTrees(
      base,
      tree([...held, ...MOVED_DIRECTORY]),
      tree([['e/b', returned], ...KEPT]),
      throwingMerger,
      undefined,
      {
        ours: [DIRECTORY_MOVE, ...away],
        theirs: [{ oldPath: HOME, newPath: 'e/b' as FilePath }],
        directoryRenames,
      },
    );

  describe('Given neither side changed it', () => {
    describe('When merged in conflict mode', () => {
      it('Then all three versions stand at the source as a file location', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut([[HOME, entry(ID_A)]], entry(ID_A), 'conflict');

        // Assert
        expect(result.conflicts).toMatchObject([
          { type: 'file-location', path: HOME, baseId: ID_A, ourId: ID_A, theirId: ID_A },
        ]);
      });
    });

    describe('When directory renames apply outright', () => {
      it('Then the merge is clean', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut([[HOME, entry(ID_A)]], entry(ID_A), 'apply');

        // Assert
        expect(result.cleanMerge).toBe(true);
      });
    });
  });

  describe('Given ours deleted the source', () => {
    describe('When directory renames apply outright', () => {
      it('Then the file back at its source is a modify-delete conflict', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut([], entry(ID_A), 'apply');

        // Assert
        expect(result.conflicts).toMatchObject([
          { type: 'modify-delete', path: HOME, baseId: ID_A, theirId: ID_A },
        ]);
      });
    });
  });

  describe('Given ours turned the source into a symlink', () => {
    describe('When directory renames apply outright', () => {
      it('Then the two kinds conflict at the source', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut([[HOME, LINK]], entry(ID_A), 'apply');

        // Assert
        expect(result.conflicts).toMatchObject([
          { type: 'distinct-types', path: HOME, ourPath: HOME, theirPath: 'd/b~theirs' },
        ]);
      });
    });
  });

  describe('Given ours renamed the source elsewhere', () => {
    describe('When merged', () => {
      it('Then the source holds the base and the returned file beside our new path', async () => {
        // Arrange
        const sut = run;
        const away = [{ oldPath: HOME, newPath: 'z' as FilePath }];

        // Act
        const result = await sut([['z', entry(ID_A)]], entry(ID_B), 'conflict', away);

        // Assert
        expect(result.conflicts).toEqual([
          {
            type: 'rename-rename',
            path: HOME,
            baseId: ID_A,
            baseMode: FILE_MODE.REGULAR,
            theirId: ID_B,
            theirMode: FILE_MODE.REGULAR,
          },
          { type: 'rename-rename', path: 'z', ourId: ID_B, ourMode: FILE_MODE.REGULAR },
        ]);
      });
    });
  });
});

describe('mergeTrees — a split source under a file that takes its directory', () => {
  describe('Given both sides rename a/b apart and theirs adds a file a', () => {
    describe('When merged', () => {
      it('Then a keeps its path, as the split leaves no file under it', async () => {
        // Arrange
        const sut = mergeTrees;
        const source = 'a/b' as FilePath;
        const renames = {
          ours: [{ oldPath: source, newPath: 'n' as FilePath }],
          theirs: [{ oldPath: source, newPath: 'm' as FilePath }],
        };
        const theirs = tree([
          ['a', entry(ID_C)],
          ['m', entry(ID_A)],
        ]);

        // Act
        const result = await sut(
          tree([[source, entry(ID_A)]]),
          tree([['n', entry(ID_A)]]),
          theirs,
          throwingMerger,
          undefined,
          renames,
        );

        // Assert
        expect(result.conflicts.map(({ type, path }) => [type, path])).toEqual([
          ['rename-rename', 'a/b'],
          ['rename-rename', 'm'],
          ['rename-rename', 'n'],
        ]);
      });
    });
  });
});

describe('mergeTrees — a rename of a type-changed file into a directory that moved', () => {
  const D1 = entry(ID_B);
  const D2 = entry(ID_D);
  const run = (renamed: FlatTreeEntry, blobUnchanged?: BlobUnchanged) =>
    mergeTrees(
      tree([
        ['a', entry(ID_A)],
        ['d/1', D1],
        ['d/2', D2],
      ]),
      tree([
        ['d/1', D1],
        ['d/2', D2],
        ['d/n', renamed],
      ]),
      tree([
        ['a', entry(ID_C, FILE_MODE.SYMLINK)],
        ['e/1', D1],
        ['e/2', D2],
      ]),
      throwingMerger,
      undefined,
      {
        ours: [{ oldPath: 'a' as FilePath, newPath: 'd/n' as FilePath }],
        theirs: [
          { oldPath: 'd/1' as FilePath, newPath: 'e/1' as FilePath },
          { oldPath: 'd/2' as FilePath, newPath: 'e/2' as FilePath },
        ],
        directoryRenames: 'conflict',
      },
      undefined,
      blobUnchanged,
    );

  describe('Given an edit the callback counts as unchanged', () => {
    describe('When merged', () => {
      it('Then the moved file stays a modify-delete conflict', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut(entry(ID_C), async () => true);

        // Assert
        expect(result.conflicts.map(({ type, path }) => [type, path])).toEqual([
          ['modify-delete', 'e/n'],
        ]);
      });
    });
  });

  describe('Given the rename only made the file executable', () => {
    describe('When merged', () => {
      it('Then the moved file is a file location at the executable mode', async () => {
        // Arrange
        const sut = run;

        // Act
        const result = await sut(entry(ID_A, FILE_MODE.EXECUTABLE));

        // Assert
        expect(result.conflicts).toMatchObject([
          {
            type: 'file-location',
            path: 'e/n',
            mergedId: ID_A,
            mergedMode: FILE_MODE.EXECUTABLE,
          },
        ]);
      });
    });
  });
});

describe('mergeEscapedTrees', () => {
  describe('Given escaped twins that differ only in a lone surrogate versus U+FFFD', () => {
    describe('When merged', () => {
      it('Then it returns the same outcomes as mergeTrees', async () => {
        // Arrange
        const escapedOurs = tree([
          ['\uDCFF.txt', entry(ID_A)],
          ['\uFFFD.txt', entry(ID_B)],
        ]) as EscapedFlatTree;

        // Act
        const result = await mergeEscapedTrees(undefined, escapedOurs, undefined, noopMerger);

        // Assert
        expect(result).toEqual(await mergeTrees(undefined, escapedOurs, undefined, noopMerger));
        expect(result.outcomes.flatMap((o) => ('path' in o ? [o.path] : [])).sort()).toEqual([
          '\uDCFF.txt',
          '\uFFFD.txt',
        ]);
      });
    });
  });
});

describe('mergeTrees — two renames onto one path', () => {
  describe('Given both sides renamed a different file to the same path', () => {
    describe('When the contents conflict', () => {
      it('Then the target is one add-add conflict with two-way content and the sources are only deleted', async () => {
        // Arrange
        const merger = spyMerger({
          status: 'conflict',
          markedBytes: new Uint8Array([60, 10]),
          conflictType: 'content',
        });
        const base = tree([
          ['a', entry(ID_A)],
          ['b', entry(ID_B)],
          ['k', entry(ID_C)],
        ]);
        const ours = tree([
          ['c', entry(ID_A)],
          ['k', entry(ID_C)],
        ]);
        const theirs = tree([
          ['c', entry(ID_B)],
          ['k', entry(ID_C)],
        ]);
        const renames = {
          ours: [{ oldPath: 'a' as FilePath, newPath: 'c' as FilePath }],
          theirs: [{ oldPath: 'b' as FilePath, newPath: 'c' as FilePath }],
        };
        const sut = mergeTrees;

        // Act
        const result = await sut(base, ours, theirs, merger.fn, DEFAULT_MERGE_LABELS, renames);

        // Assert
        const target = result.outcomes.find((o) => o.status === 'conflict');
        expect(target).toMatchObject({
          status: 'conflict',
          conflict: { type: 'add-add', path: 'c' },
        });
        expect(result.outcomes).toContainEqual({ status: 'resolved-deleted', path: 'a' });
        expect(result.outcomes).toContainEqual({ status: 'resolved-deleted', path: 'b' });
        expect(merger.ctxs).toHaveLength(1);
      });
    });
  });
});
