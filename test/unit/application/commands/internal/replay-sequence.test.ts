import { describe, expect, it, vi } from 'vitest';

import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  type ReplayCommand,
  resumeNoCommitReplay,
  stopThenRethrow,
  toConflictList,
} from '../../../../../src/application/commands/internal/replay-sequence.js';
import type { MergeConflict } from '../../../../../src/domain/merge/index.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';

const conflictAt = (path: string): MergeConflict => ({ type: 'content', path: path as FilePath });

describe('toConflictList', () => {
  describe('Given a conflict at a path holding a lone escape', () => {
    describe('When mapping to the public list', () => {
      it('Then the path is its replacement-character view', () => {
        // Arrange
        const conflicts = [conflictAt('\uDCFF.txt')];

        // Act
        const result = toConflictList(conflicts);

        // Assert
        expect(result).toEqual([{ path: '�.txt', type: 'content' }]);
      });
    });
  });

  describe('Given a conflict at a well-formed path', () => {
    describe('When mapping to the public list', () => {
      it('Then the path is unchanged', () => {
        // Arrange
        const conflicts = [conflictAt('a/é.txt')];

        // Act
        const result = toConflictList(conflicts);

        // Assert
        expect(result).toEqual([{ path: 'a/é.txt', type: 'content' }]);
      });
    });
  });
});

describe('stopThenRethrow', () => {
  const OID = 'a'.repeat(40) as ObjectId;
  const OPTS = { recordOrigin: false, allowEmpty: false, noCommit: false };
  const COMMAND = { todoCommand: 'pick' } as ReplayCommand;
  const stopOf = (multiPick: boolean) => ({
    seq: { multiPick, sequenceHead: OID },
    remaining: [OID],
    currentHead: OID,
  });

  describe('Given a sequence whose sequencer write fails too', () => {
    describe('When the replay failure is rethrown', () => {
      it('Then the replay failure wins and carries the write failure as its cause', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const replayFailure = new Error('replay failed');
        const writeFailure = new Error('disk full');
        vi.spyOn(ctx.fs, 'writeUtf8').mockRejectedValue(writeFailure);
        const sut = stopThenRethrow;

        // Act
        const thrown = await sut(ctx, COMMAND, replayFailure, stopOf(true), OPTS).catch(
          (e: unknown) => e,
        );

        // Assert
        expect(thrown).toBe(replayFailure);
        expect((thrown as Error).cause).toBe(writeFailure);
      });
    });
  });

  describe('Given a single commit', () => {
    describe('When the replay failure is rethrown', () => {
      it('Then it is thrown as is, with no cause and nothing written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const replayFailure = new Error('replay failed');
        const write = vi.spyOn(ctx.fs, 'writeUtf8');
        const sut = stopThenRethrow;

        // Act
        const thrown = await sut(ctx, COMMAND, replayFailure, stopOf(false), OPTS).catch(
          (e: unknown) => e,
        );

        // Assert
        expect(thrown).toBe(replayFailure);
        expect((thrown as Error).cause).toBeUndefined();
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
        write.mockRestore();
      });
    });
  });
});

describe('resumeNoCommitReplay', () => {
  const OID = 'a'.repeat(40) as ObjectId;

  describe('Given nothing left to replay', () => {
    describe('When the no-commit sequence resumes', () => {
      it('Then it ends the sequencer and writes no marker', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/sequencer/head`, `${OID}\n`);
        const command = {
          writeNoCommitMarkers: () => Promise.reject(new Error('a marker was written')),
        } as unknown as ReplayCommand;
        const resume = {
          seq: { multiPick: true, sequenceHead: OID },
          opts: { recordOrigin: false, allowEmpty: false, noCommit: true },
          currentHead: OID,
        };
        const sut = resumeNoCommitReplay;

        // Act
        const result = await sut(ctx, command, [], resume);

        // Assert
        expect(result).toEqual({ kind: 'no-commit', sources: [] });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });
});
