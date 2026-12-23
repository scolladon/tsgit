import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../../src/application/commands/add.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  advanceAbortSafety,
  openReplayResume,
  openReplayRun,
  type ReplayCommand,
  refusePickThenRethrow,
  replaySequence,
  resumeNoCommitReplay,
  stopSequence,
  stopThenRethrow,
  toConflictList,
  touchAbortSafety,
} from '../../../../../src/application/commands/internal/replay-sequence.js';
import {
  readAbortSafety,
  writeAbortSafety,
  writeSequencerTodo,
} from '../../../../../src/application/commands/internal/sequencer-state.js';
import { acquireIndexLock } from '../../../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { resolveRef } from '../../../../../src/application/primitives/resolve-ref.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import type { MergeConflict } from '../../../../../src/domain/merge/index.js';
import type {
  AuthorIdentity,
  CommitData,
  FilePath,
  ObjectId,
  RefName,
} from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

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
    seq: { multiPick, sequenceHead: OID, known: new Map(), todoOnDisk: undefined },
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

describe('refusePickThenRethrow', () => {
  const OID = 'a'.repeat(40) as ObjectId;
  const OPTS = { recordOrigin: false, allowEmpty: false, noCommit: false };
  const COMMAND = { todoCommand: 'pick' } as ReplayCommand;

  describe('Given a lone run beside a sequencer whose abort-safety write fails', () => {
    describe('When the refusal is rethrown', () => {
      it('Then the refusal wins and carries the write failure as its cause', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/sequencer/head`, `${OID}\n`);
        const refusal = new TsgitError({ code: 'RESOURCE_LOCKED', resource: 'index', path: 'l' });
        const writeFailure = new Error('disk full');
        vi.spyOn(ctx.fs, 'writeUtf8').mockRejectedValue(writeFailure);
        const sut = refusePickThenRethrow;
        const stop = {
          seq: { multiPick: false, sequenceHead: OID, known: new Map(), todoOnDisk: undefined },
          remaining: [OID],
          at: 0,
          cData: { parents: [OID] } as unknown as CommitData,
          currentHead: OID,
        };

        // Act
        const thrown = await sut(ctx, COMMAND, refusal, stop, OPTS).catch((e: unknown) => e);

        // Assert
        expect(thrown).toBe(refusal);
        expect((thrown as Error).cause).toBe(writeFailure);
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
          seq: { multiPick: true, sequenceHead: OID, known: new Map(), todoOnDisk: undefined },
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

describe('openReplayRun', () => {
  const AUTHOR: AuthorIdentity = {
    name: 'Ada',
    email: 'ada@example.com',
    timestamp: 1_700_000_000,
    timezoneOffset: '+0000',
  };
  const T0 = 1_700_000_000_000;
  const LATER_MS = 10_000;
  const COMMAND = {
    operation: 'cherry-pick',
    todoCommand: 'pick',
    detachedRefusal: 'cherry-pick',
  } as ReplayCommand;

  afterEach(() => {
    vi.useRealTimers();
  });

  const driftedRepo = async (): Promise<Context> => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'v1\n');
    await add(ctx, ['f']);
    await commit(ctx, { message: 'base', author: AUTHOR, committer: AUTHOR });
    vi.setSystemTime(T0 + LATER_MS);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'v1\n');
    return ctx;
  };

  const mtimeOfF = async (ctx: Context): Promise<number> => {
    const found = (await readIndex(ctx)).entries.find((e) => e.path === 'f');
    if (found === undefined) throw new Error('f is not tracked');
    return found.mtimeSeconds;
  };

  describe('Given f drifted and a resolvable revision', () => {
    describe('When the replay run opens', () => {
      it('Then the index on disk carries the new stat of f', async () => {
        // Arrange
        const ctx = await driftedRepo();
        const before = await mtimeOfF(ctx);
        const sut = openReplayRun;

        // Act
        await sut(ctx, COMMAND, ['HEAD']);

        // Assert
        expect(await mtimeOfF(ctx)).toBeGreaterThan(before);
      });
    });
  });

  describe('Given f drifted and an unknown revision', () => {
    describe('When the replay run opens', () => {
      it('Then it refuses REF_NOT_FOUND and the index bytes are unchanged', async () => {
        // Arrange
        const ctx = await driftedRepo();
        const bytes = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
        const sut = openReplayRun;

        // Act
        const thrown = await sut(ctx, COMMAND, ['nosuch']).catch((e: unknown) => e);

        // Assert
        expect(thrown).toMatchObject({ data: { code: 'REF_NOT_FOUND' } });
        expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(bytes);
      });
    });
  });

  const UNMERGED_STAGES = [1, 2, 3] as const;

  const withUnmergedX = async (ctx: Context): Promise<void> => {
    const f = (await readIndex(ctx)).entries.find((e) => e.path === 'f');
    if (f === undefined) throw new Error('f is not tracked');
    const unmerged = UNMERGED_STAGES.map((stage) => ({
      ...f,
      path: 'x' as FilePath,
      flags: { ...f.flags, stage },
    }));
    const lock = await acquireIndexLock(ctx);
    await lock.commit([f, ...unmerged], 'update');
  };

  const headOf = async (ctx: Context): Promise<ObjectId> => {
    const id = await resolveRef(ctx, 'HEAD' as RefName);
    if (id === undefined) throw new Error('HEAD does not resolve');
    return id;
  };

  const writeMarker = async (ctx: Context, name: string): Promise<void> =>
    ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${name}`, `${await headOf(ctx)}\n`);

  const writeTodoOf = async (ctx: Context, command: 'pick' | 'revert'): Promise<void> => {
    await writeSequencerTodo(ctx, [{ command, oid: await headOf(ctx), subject: 'base' }]);
  };

  const failureOf = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
      return undefined;
    } catch (err) {
      return (err as TsgitError).data;
    }
  };

  describe.each(['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'MERGE_HEAD'])(
    'Given unmerged entries and %s',
    (marker) => {
      describe('When the replay run opens on one revision', () => {
        it('Then it returns and the index on disk carries the new stat of f', async () => {
          // Arrange
          const ctx = await driftedRepo();
          await withUnmergedX(ctx);
          await writeMarker(ctx, marker);
          const before = await mtimeOfF(ctx);
          const sut = openReplayRun;

          // Act
          const result = await sut(ctx, COMMAND, ['HEAD']);

          // Assert
          expect(result.ourId).toBe(await headOf(ctx));
          expect(await mtimeOfF(ctx)).toBeGreaterThan(before);
        });
      });
    },
  );

  describe.each([
    ['pick', 'cherry-pick'],
    ['revert', 'revert'],
  ] as const)('Given unmerged entries, a sequence and a todo led by %s', (command, operation) => {
    describe('When the replay run opens', () => {
      it('Then it refuses OPERATION_IN_PROGRESS for the operation and the index is already refreshed', async () => {
        // Arrange
        const ctx = await driftedRepo();
        await withUnmergedX(ctx);
        await writeTodoOf(ctx, command);
        const before = await mtimeOfF(ctx);
        const sut = openReplayRun;

        // Act
        const data = await failureOf(() => sut(ctx, COMMAND, ['HEAD', 'HEAD']));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation });
        expect(await mtimeOfF(ctx)).toBeGreaterThan(before);
      });
    });
  });

  describe('Given unmerged entries and the rebase state', () => {
    describe('When the replay run opens', () => {
      it('Then it refuses OPERATION_IN_PROGRESS rebase', async () => {
        // Arrange
        const ctx = await driftedRepo();
        await withUnmergedX(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/head-name`, 'refs/heads/main\n');
        const sut = openReplayRun;

        // Act
        const data = await failureOf(() => sut(ctx, COMMAND, ['HEAD']));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'rebase' });
      });
    });
  });

  describe('Given unmerged entries, a single revision and a todo', () => {
    describe('When the replay run opens', () => {
      it('Then it returns', async () => {
        // Arrange
        const ctx = await driftedRepo();
        await withUnmergedX(ctx);
        await writeTodoOf(ctx, 'pick');
        const sut = openReplayRun;

        // Act
        const result = await sut(ctx, COMMAND, ['HEAD']);

        // Assert
        expect(result.ourId).toBe(await headOf(ctx));
      });
    });
  });

  describe('Given unmerged entries, a sequence and no todo', () => {
    describe('When the replay run opens', () => {
      it('Then it returns', async () => {
        // Arrange
        const ctx = await driftedRepo();
        await withUnmergedX(ctx);
        const sut = openReplayRun;

        // Act
        const result = await sut(ctx, COMMAND, ['HEAD', 'HEAD']);

        // Assert
        expect(result.ourId).toBe(await headOf(ctx));
      });
    });
  });

  describe('Given a clean index and CHERRY_PICK_HEAD', () => {
    describe('When the replay run opens', () => {
      it('Then it returns HEAD and leaves the marker in place', async () => {
        // Arrange
        const ctx = await driftedRepo();
        await writeMarker(ctx, 'CHERRY_PICK_HEAD');
        const sut = openReplayRun;

        // Act
        const result = await sut(ctx, COMMAND, ['HEAD']);

        // Assert
        expect(result.ourId).toBe(await headOf(ctx));
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(true);
      });
    });
  });
});

describe('touchAbortSafety', () => {
  const STALE = 'a'.repeat(40) as ObjectId;
  const HEAD = 'b'.repeat(40) as ObjectId;

  describe('Given a sequencer directory holding a stale abort-safety', () => {
    describe('When the head is touched', () => {
      it('Then abort-safety names that head', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await writeAbortSafety(ctx, STALE);
        const sut = touchAbortSafety;

        // Act
        await sut(ctx, HEAD);

        // Assert
        expect(await readAbortSafety(ctx)).toBe(HEAD);
      });
    });
  });

  describe('Given no sequencer directory', () => {
    describe('When the head is touched', () => {
      it('Then no sequencer directory appears', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const sut = touchAbortSafety;

        // Act
        await sut(ctx, HEAD);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });
});

describe('advanceAbortSafety', () => {
  const STALE = 'a'.repeat(40) as ObjectId;
  const HEAD = 'b'.repeat(40) as ObjectId;

  describe.each([
    ['a single run', false, HEAD],
    ['a multi-pick run', true, STALE],
  ] as const)(
    'Given %s beside a sequencer holding a stale abort-safety',
    (_label, multiPick, expected) => {
      describe('When a commit advances it', () => {
        it(`Then abort-safety names ${multiPick ? 'the stale commit' : 'the new head'}`, async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await writeAbortSafety(ctx, STALE);
          const sut = advanceAbortSafety;

          // Act
          await sut(
            ctx,
            { multiPick, sequenceHead: STALE, known: new Map(), todoOnDisk: undefined },
            HEAD,
          );

          // Assert
          expect(await readAbortSafety(ctx)).toBe(expected);
        });
      });
    },
  );
});

/** A repository with two commits, and their ids. */
const twoCommitRepo = async (): Promise<{ ctx: Context; first: ObjectId; second: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  const author: AuthorIdentity = {
    name: 'Ada',
    email: 'ada@example.com',
    timestamp: 1_700_000_000,
    timezoneOffset: '+0000',
  };
  const commitFile = async (path: string): Promise<ObjectId> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, `${path}\n`);
    await add(ctx, [path]);
    return (await commit(ctx, { message: path, author })).id;
  };
  return { ctx, first: await commitFile('a'), second: await commitFile('b') };
};

describe('stopSequence', () => {
  describe('Given a map holding shorter texts than a lookup would give', () => {
    describe('When a multi-pick sequence stops', () => {
      it("Then the todo holds the map's texts", async () => {
        // Arrange
        const { ctx, first, second } = await twoCommitRepo();
        const known = new Map([
          [first, first.slice(0, 4)],
          [second, second.slice(0, 4)],
        ]);
        const stop = {
          seq: { multiPick: true, sequenceHead: first, known, todoOnDisk: undefined },
          remaining: [first, second],
          currentHead: first,
        };
        const sut = stopSequence;

        // Act
        await sut(ctx, { todoCommand: 'pick' } as ReplayCommand, stop, {
          recordOrigin: false,
          allowEmpty: false,
          noCommit: false,
        });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`)).toBe(
          `pick ${first.slice(0, 4)} a\npick ${second.slice(0, 4)} b\n`,
        );
      });
    });
  });
});

describe('replaySequence', () => {
  describe('Given a commit whose abbreviation the run read up front', () => {
    describe('When the commit is applied', () => {
      it('Then it is named by that abbreviation, and its stop comes back unpersisted', async () => {
        // Arrange
        const { ctx, first, second } = await twoCommitRepo();
        const applyOne = vi.fn(() => Promise.resolve({ kind: 'empty' as const }));
        const sut = replaySequence;

        // Act
        const result = await sut(ctx, { todoCommand: 'pick' } as ReplayCommand, {
          todo: [second],
          startOurId: first,
          seq: {
            multiPick: true,
            sequenceHead: first,
            known: new Map([[second, 'abcd']]),
            todoOnDisk: undefined,
          },
          opts: { recordOrigin: false, allowEmpty: false, noCommit: false },
          applyOne,
        });

        // Assert
        expect(applyOne).toHaveBeenCalledWith(
          expect.objectContaining({ source: second, abbrev: 'abcd' }),
          first,
        );
        expect(result).toMatchObject({ kind: 'stopped', outcome: { kind: 'empty' } });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });
});

describe('stopSequence after a resume', () => {
  describe('Given a todo on disk whose lines a rebuild would spell otherwise', () => {
    describe('When the sequence stops on its last commit', () => {
      it('Then the todo keeps that line, and no sequencer/head is written', async () => {
        // Arrange
        const { ctx, first, second } = await twoCommitRepo();
        const todoOnDisk = [first, second].map((oid) => ({
          command: 'pick' as const,
          oid,
          subject: 'reworded',
          written: oid.slice(0, 12),
        }));
        const stop = {
          seq: { multiPick: true, sequenceHead: undefined, known: new Map(), todoOnDisk },
          remaining: [second],
          currentHead: first,
        };
        const sut = stopSequence;

        // Act
        await sut(ctx, { todoCommand: 'pick' } as ReplayCommand, stop, {
          recordOrigin: false,
          allowEmpty: false,
          noCommit: false,
        });

        // Assert
        const sequencer = `${ctx.layout.gitDir}/sequencer`;
        expect(await ctx.fs.readUtf8(`${sequencer}/todo`)).toBe(
          `pick ${second.slice(0, 12)} reworded\n`,
        );
        expect(await ctx.fs.exists(`${sequencer}/head`)).toBe(false);
      });
    });
  });
});

describe('openReplayResume', () => {
  const stoppedAt = (source: ObjectId) =>
    ({
      todoCommand: 'pick',
      readStopHead: () => Promise.resolve(source),
    }) as unknown as ReplayCommand;

  describe('Given a todo of two entries', () => {
    describe('When the resume opens', () => {
      it('Then it knows one abbreviation per entry', async () => {
        // Arrange
        const { ctx, first, second } = await twoCommitRepo();
        await writeSequencerTodo(ctx, [
          { command: 'pick', oid: first, subject: 'a' },
          { command: 'pick', oid: second, subject: 'b' },
        ]);
        const sut = openReplayResume;

        // Act
        const result = await sut(ctx, stoppedAt(first), 'cherryPick.continue');

        // Assert
        expect(result.known).toEqual(
          new Map([
            [first, first.slice(0, 7)],
            [second, second.slice(0, 7)],
          ]),
        );
      });
    });
  });

  describe('Given a lone stopped pick with no todo', () => {
    describe('When the resume opens', () => {
      it('Then it knows no abbreviation', async () => {
        // Arrange
        const { ctx, first } = await twoCommitRepo();
        const sut = openReplayResume;

        // Act
        const result = await sut(ctx, stoppedAt(first), 'cherryPick.continue');

        // Assert
        expect(result.known).toEqual(new Map());
      });
    });
  });
});
