import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { stagingSplitRenames } from '../../../../../src/application/primitives/internal/split-rename-blobs.js';
import { readBlob } from '../../../../../src/application/primitives/read-blob.js';
import type {
  ConflictType,
  MergeConflict,
  MergeOutcome,
  TreeMergeResult,
} from '../../../../../src/domain/merge/merge-types.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/index.js';

const OUR_ID = 'a'.repeat(40) as ObjectId;
const THEIR_ID = 'b'.repeat(40) as ObjectId;
const PATH = 'p' as FilePath;
const BYTES = new TextEncoder().encode('merged content');

const resultOf = (outcomes: ReadonlyArray<MergeOutcome>): TreeMergeResult => ({
  outcomes,
  conflicts: outcomes.flatMap((outcome) =>
    outcome.status === 'conflict' ? [outcome.conflict] : [],
  ),
  cleanMerge: false,
});

const conflictResult = (type: ConflictType, rest: Partial<MergeConflict>): TreeMergeResult =>
  resultOf([{ status: 'conflict', conflict: { type, path: PATH, ...rest } }]);

describe('stagingSplitRenames', () => {
  describe('Given a file-directory conflict whose file side holds merged bytes', () => {
    describe.each([
      ['our', { ourId: OUR_ID, ourMode: FILE_MODE.REGULAR }, 'ourId', 'theirId'],
      ['their', { theirId: THEIR_ID, theirMode: FILE_MODE.REGULAR }, 'theirId', 'ourId'],
    ] as const)('When the file is on %s side', (_side, ids, stagedKey, absentKey) => {
      it('Then the side holds a stored blob with those bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = stagingSplitRenames;
        const treeMerge = conflictResult('file-directory', { ...ids, conflictContent: BYTES });

        // Act
        const result = await sut(ctx, treeMerge);

        // Assert
        const staged = result.conflicts[0];
        const stagedId = staged?.[stagedKey];
        expect(stagedId).toBeDefined();
        expect((await readBlob(ctx, stagedId as ObjectId)).content).toEqual(BYTES);
        expect(staged?.[absentKey]).toBeUndefined();
        const outcome = result.outcomes[0];
        expect(outcome?.status === 'conflict' ? outcome.conflict : undefined).toBe(staged);
      });
    });
  });

  describe('Given a rename-rename conflict with merged bytes', () => {
    describe('When staged', () => {
      it('Then our side holds a stored blob with those bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = stagingSplitRenames;
        const treeMerge = conflictResult('rename-rename', {
          ourId: OUR_ID,
          ourMode: FILE_MODE.REGULAR,
          conflictContent: BYTES,
        });

        // Act
        const result = await sut(ctx, treeMerge);

        // Assert
        const stagedId = result.conflicts[0]?.ourId;
        expect((await readBlob(ctx, stagedId as ObjectId)).content).toEqual(BYTES);
      });
    });
  });

  describe('Given a rename-rename conflict that holds both sides and merged bytes', () => {
    describe('When staged', () => {
      it('Then each side keeps its own stage', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = stagingSplitRenames;
        const treeMerge = conflictResult('rename-rename', {
          ourId: OUR_ID,
          theirId: THEIR_ID,
          conflictContent: BYTES,
        });

        // Act
        const result = await sut(ctx, treeMerge);

        // Assert
        expect(result.conflicts[0]).toBe(treeMerge.conflicts[0]);
      });
    });
  });

  describe('Given a file-directory conflict without bytes', () => {
    describe('When staged', () => {
      it('Then the conflict comes back as it was', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = stagingSplitRenames;
        const treeMerge = conflictResult('file-directory', { ourId: OUR_ID });

        // Act
        const result = await sut(ctx, treeMerge);

        // Assert
        expect(result.conflicts[0]).toBe(treeMerge.conflicts[0]);
      });
    });
  });

  describe('Given a content conflict with bytes', () => {
    describe('When staged', () => {
      it('Then the conflict is left alone', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = stagingSplitRenames;
        const treeMerge = conflictResult('content', { ourId: OUR_ID, conflictContent: BYTES });

        // Act
        const result = await sut(ctx, treeMerge);

        // Assert
        expect(result.conflicts[0]).toBe(treeMerge.conflicts[0]);
      });
    });
  });

  describe('Given a clean outcome', () => {
    describe('When staged', () => {
      it('Then the outcome is returned as it is', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = stagingSplitRenames;
        const outcome: MergeOutcome = {
          status: 'resolved-known',
          path: PATH,
          id: OUR_ID,
          mode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await sut(ctx, resultOf([outcome]));

        // Assert
        expect(result.outcomes[0]).toBe(outcome);
      });
    });
  });
});
