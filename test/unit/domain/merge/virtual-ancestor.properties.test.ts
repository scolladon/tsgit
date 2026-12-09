/**
 * Properties of the virtual base: no two entries share a path, every
 * clean outcome survives as an entry of its own, merged bytes are kept and
 * a deleted path leaves no entry.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { MergeOutcome } from '../../../../src/domain/merge/merge-types.js';
import { settleVirtualAncestor } from '../../../../src/domain/merge/virtual-ancestor.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const id = fc.stringMatching(/^[0-9a-f]{40}$/).map((v) => v as ObjectId);
const mode = fc.constantFrom(FILE_MODE.REGULAR, FILE_MODE.EXECUTABLE, FILE_MODE.SYMLINK);
const bytes = fc.uint8Array({ maxLength: 8 });
const conflictType = fc.constantFrom(
  'content',
  'add-add',
  'distinct-types',
  'file-directory',
  'modify-delete',
  'rename-delete',
  'type-change',
  'rename-rename',
  'file-location',
  'gitlink',
  'binary',
);

/** `movedPath` is a path no outcome occupies, where a conflict may park a side. */
const outcomeAt = (path: FilePath, movedPath: FilePath): fc.Arbitrary<MergeOutcome> =>
  fc.oneof(
    fc.record({ status: fc.constant('unchanged' as const), path: fc.constant(path), id, mode }),
    fc.record({
      status: fc.constant('resolved-known' as const),
      path: fc.constant(path),
      id,
      mode,
    }),
    fc.record({
      status: fc.constant('resolved-merged' as const),
      path: fc.constant(path),
      bytes,
      mode,
    }),
    fc.record({ status: fc.constant('resolved-deleted' as const), path: fc.constant(path) }),
    fc.record({
      status: fc.constant('conflict' as const),
      conflict: fc.record(
        {
          type: conflictType,
          path: fc.constant(path),
          ourPath: fc.constant(movedPath),
          theirPath: fc.constant(movedPath),
          baseId: id,
          ourId: id,
          theirId: id,
          baseMode: mode,
          ourMode: mode,
          theirMode: mode,
          conflictContent: bytes,
          mergedMode: mode,
          mergedId: id,
        },
        { requiredKeys: ['type', 'path'] },
      ),
    }),
  );

const outcomes = fc
  .uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 16 })
  .chain((paths) => {
    const occupied = paths.slice(0, paths.length >> 1);
    const parking = paths.slice(occupied.length);
    return fc.tuple(...occupied.map((p, i) => outcomeAt(p as FilePath, parking[i] as FilePath)));
  });

describe('settleVirtualAncestor properties', () => {
  describe('Given an arbitrary merge result with unique paths', () => {
    describe('When settled', () => {
      it('Then no two leaves share a path, clean outcomes keep their entry and a deleted path has none', () => {
        // Arrange
        const sut = settleVirtualAncestor;

        // Act & Assert
        fc.assert(
          fc.property(outcomes, (list) => {
            const result = sut({ outcomes: list, conflicts: [], cleanMerge: false });
            const paths = result.map((leaf) => leaf.path);
            expect(new Set(paths).size).toBe(paths.length);
            for (const outcome of list) {
              if (outcome.status === 'unchanged' || outcome.status === 'resolved-known') {
                expect(result).toContainEqual({
                  path: outcome.path,
                  mode: outcome.mode,
                  id: outcome.id,
                });
              }
              if (outcome.status === 'resolved-merged') {
                expect(result).toContainEqual({
                  path: outcome.path,
                  mode: outcome.mode,
                  bytes: outcome.bytes,
                });
              }
              if (outcome.status === 'resolved-deleted') {
                expect(paths).not.toContain(outcome.path);
              }
            }
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});
