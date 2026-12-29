import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { writeCherryPickHead } from '../../../../src/application/commands/internal/cherry-pick-state.js';
import {
  writeMergeHeads,
  writeMergeMsg,
} from '../../../../src/application/commands/internal/merge-state.js';
import { bindRevertNamespace } from '../../../../src/application/commands/internal/revert-namespace.js';
import { writeRevertHead } from '../../../../src/application/commands/internal/revert-state.js';
import {
  readAbortSafety,
  readSequencerTodo,
  writeAbortSafety,
  writeSequencerTodo,
} from '../../../../src/application/commands/internal/sequencer-state.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import {
  revertAbort,
  revertContinue,
  revertRun,
  revertSkip,
} from '../../../../src/application/commands/revert.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { writeSymbolicRef } from '../../../../src/application/primitives/write-symbolic-ref.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type {
  AuthorIdentity,
  CommitData,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { asBareContext, failSourceLoad, snapshotFiles } from './fixtures.js';

const MAIN_AUTHOR: AuthorIdentity = {
  name: 'Main',
  email: 'main@z',
  timestamp: 1,
  timezoneOffset: '+0000',
};

const work = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;

const setUser = (ctx: Context): Promise<void> =>
  ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Vera\n\temail = vera@x\n'),
  );

const readCommit = async (ctx: Context, id: ObjectId): Promise<CommitData> => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('not a commit');
  return obj.data;
};

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (err) {
    return (err as TsgitError).data.code;
  }
};

const dataOf = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await run();
    throw new Error('expected a throw');
  } catch (err) {
    return (err as TsgitError).data as unknown as Record<string, unknown>;
  }
};

const gitDir = (ctx: Context): string => ctx.layout.gitDir;

const FROZEN_SECONDS = 1_800_000_000;

/** Freezes the wall clock every reflog entry reads its timestamp from. */
const freezeClock = (): void => {
  vi.spyOn(Date, 'now').mockReturnValue(FROZEN_SECONDS * 1000);
};

/** `name`'s newest reflog entry, as the raw line the files backend writes. */
const lastReflogLine = async (ctx: Context, name: string): Promise<string | undefined> => {
  const last = (await readReflog(ctx, name as RefName)).at(-1);
  if (last === undefined) return undefined;
  const { oldId, newId, identity, message } = last;
  return `${oldId} ${newId} ${identity.name} <${identity.email}> ${identity.timestamp} ${identity.timezoneOffset}\t${message}`;
};

/** Points `HEAD` at `refs/heads/s`, itself a symbolic ref naming `branch`. */
const chainHeadThroughS = async (ctx: Context, branch: string): Promise<void> => {
  await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, branch as RefName);
  await writeSymbolicRef(ctx, 'HEAD' as RefName, 'refs/heads/s' as RefName);
};

const exists = (ctx: Context, rel: string): Promise<boolean> =>
  ctx.fs.exists(`${gitDir(ctx)}/${rel}`);

/** Linear history on main: c1 base, c2 changes line 2. Returns ctx + ids. */
const seedLinear = async (): Promise<{ ctx: Context; c1: ObjectId; c2: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nb\nc\n');
  await add(ctx, ['f.txt']);
  const c1 = await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB2\nc\n');
  await add(ctx, ['f.txt']);
  const c2 = await commit(ctx, { message: 'c2 mid', author: MAIN_AUTHOR });
  return { ctx, c1: c1.id, c2: c2.id };
};

/**
 * `seedLinear`, then c3 hand-undoes c2, c4 changes line 3, c5 hand-undoes c4
 * and c6 adds g.txt — reverting c2 or c4 is empty, reverting c6 is not.
 */
const seedUndone = async (): Promise<{
  ctx: Context;
  c2: ObjectId;
  c4: ObjectId;
  c6: ObjectId;
}> => {
  const { ctx, c2 } = await seedLinear();
  const edit = async (name: string, content: string, message: string): Promise<ObjectId> => {
    await ctx.fs.writeUtf8(work(ctx, name), content);
    await add(ctx, [name]);
    return (await commit(ctx, { message, author: MAIN_AUTHOR })).id;
  };
  await edit('f.txt', 'a\nb\nc\n', 'c3 undo c2');
  const c4 = await edit('f.txt', 'a\nb\nC4\n', 'c4 line3');
  await edit('f.txt', 'a\nb\nc\n', 'c5 undo c4');
  const c6 = await edit('g.txt', 'g\n', 'c6 add g');
  return { ctx, c2, c4, c6 };
};

describe('revert run', () => {
  describe('Given a clean single revert of the tip', () => {
    describe('When revertRun targets HEAD', () => {
      it('Then creates a single-parent Revert commit authored by the current identity', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedLinear();

        // Act
        const result = await revertRun(ctx, { commits: ['HEAD'] });

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits).toHaveLength(1);
        const created = result.commits[0]?.created as ObjectId;
        expect(result.commits[0]?.source).toBe(c2);
        const cData = await readCommit(ctx, created);
        expect(cData.parents).toEqual([c2]);
        expect(cData.author.name).toBe('Vera');
        expect(cData.author.email).toBe('vera@x');
        expect(cData.committer.name).toBe('Vera');
        expect(cData.committer.email).toBe('vera@x');
        expect(cData.message).toBe(`Revert "c2 mid"\n\nThis reverts commit ${c2}.\n`);
        // the reverse merge restores c1's tree
        expect(cData.tree).toBe((await readCommit(ctx, c1)).tree);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('a\nb\nc\n');
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(created);
      });
    });

    describe('When the revert commits cleanly', () => {
      it('Then records a `revert: Revert "<subject>"` reflog entry', async () => {
        // Arrange
        const { ctx } = await seedLinear();

        // Act
        await revertRun(ctx, { commits: ['HEAD'] });

        // Assert
        const reflog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(reflog.at(-1)?.message).toBe('revert: Revert "c2 mid"');
      });

      it('Then leaves no in-progress state', async () => {
        // Arrange
        const { ctx } = await seedLinear();

        // Act
        await revertRun(ctx, { commits: ['HEAD'] });

        // Assert
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'MERGE_MSG')).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given a revert that conflicts with later history', () => {
    describe('When the reverse merge cannot apply cleanly', () => {
      it('Then stops with REVERT_HEAD, the Revert MERGE_MSG, and unmerged index', async () => {
        // Arrange — c3 changes the same line c2 did, so reverting c2 conflicts.
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c3 top', author: MAIN_AUTHOR });

        // Act
        const result = await revertRun(ctx, { commits: [c2] });

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.commit).toBe(c2);
        expect(result.remaining).toBe(0);
        expect(result.conflicts.map((c) => c.path)).toContain('f.txt');
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).toBe(`${c2}\n`);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`)).toBe(
          `Revert "c2 mid"\n\nThis reverts commit ${c2}.\n\n# Conflicts:\n#\tf.txt\n`,
        );
        const index = await readIndex(ctx);
        expect(index.entries.some((e) => e.flags.stage !== 0)).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toContain('<<<<<<< HEAD\n');
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toContain(
          `>>>>>>> parent of ${c2.slice(0, 7)} (c2 mid)\n`,
        );
      });

      it('Then MERGE_MSG lists recorded paths when a distinct-types conflict occurs', async () => {
        // Arrange — c0 has `p` as regular file; cA makes `p` a symlink; cB
        // changes the symlink target. Reverting cA: base=cA's tree (symlink),
        // ours=cB's HEAD (symlink), theirs=cA's parent=c0 (regular).
        // → distinct-types: ours stays (symlink at p), theirs renamed p~parent…
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        // c0 — regular p
        await ctx.fs.writeUtf8(work(ctx, 'p'), 'regular-content\n');
        await add(ctx, ['p']);
        await commit(ctx, { message: 'c0 base', author: MAIN_AUTHOR });
        // cA — replace p with a symlink (the commit we will revert)
        await ctx.fs.rm(work(ctx, 'p'));
        await ctx.fs.symlink('target-a', work(ctx, 'p'));
        await add(ctx, ['p']);
        const cA = await commit(ctx, { message: 'make p a symlink', author: MAIN_AUTHOR });
        // cB — change the symlink target (HEAD at revert time)
        await ctx.fs.rm(work(ctx, 'p'));
        await ctx.fs.symlink('target-b', work(ctx, 'p'));
        await add(ctx, ['p']);
        await commit(ctx, { message: 'change symlink target', author: MAIN_AUTHOR });

        // Act — revert cA
        const result = await revertRun(ctx, { commits: [cA.id] });

        // Assert — distinct-types conflict, MERGE_MSG lists both recorded paths
        expect(result.kind).toBe('conflict');
        const mergeMsg = await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`);
        const abbrev = cA.id.slice(0, 7);
        const renamedPath = `p~parent of ${abbrev} (make p a symlink)`;
        expect(mergeMsg).toContain('#\tp\n');
        expect(mergeMsg).toContain(`#\t${renamedPath}\n`);
      });
    });
  });

  describe('Given a revert whose change is already undone', () => {
    describe('When reverting the same commit twice', () => {
      it('Then the second revert stops empty with no in-progress state', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await revertRun(ctx, { commits: [c2] });

        // Act — c2 is already reverted, so reverting it again is a no-op.
        const result = await revertRun(ctx, { commits: [c2] });

        // Assert
        expect(result.kind).toBe('empty');
        if (result.kind !== 'empty') throw new Error('expected empty');
        expect(result.commit).toBe(c2);
        expect(result.remaining).toBe(0);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });

      it('Then MERGE_MSG holds the revert message of the commit', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await revertRun(ctx, { commits: [c2] });

        // Act
        await revertRun(ctx, { commits: [c2] });

        // Assert
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`)).toBe(
          `Revert "c2 mid"\n\nThis reverts commit ${c2}.\n`,
        );
      });
    });
  });

  describe('Given a root commit', () => {
    describe('When reverting it', () => {
      it('Then deletes every path the root introduced', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f1.txt'), '1\n');
        await ctx.fs.writeUtf8(work(ctx, 'f2.txt'), '2\n');
        await add(ctx, ['f1.txt', 'f2.txt']);
        const root = await commit(ctx, { message: 'c1 root', author: MAIN_AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, 'f3.txt'), '3\n');
        await add(ctx, ['f3.txt']);
        await commit(ctx, { message: 'c2 add f3', author: MAIN_AUTHOR });

        // Act
        const result = await revertRun(ctx, { commits: [root.id] });

        // Assert
        expect(result.kind).toBe('reverted');
        expect(await ctx.fs.exists(work(ctx, 'f1.txt'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'f2.txt'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'f3.txt'))).toBe(true);
      });
    });
  });

  describe('Given an unstaged change on a path the revert does not touch', () => {
    describe('When run', () => {
      it('Then reverts the commit and leaves the change in place', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(work(ctx, 'other.txt'), 'o\n');
        await add(ctx, ['other.txt']);
        await commit(ctx, { message: 'c3 other', author: MAIN_AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, 'other.txt'), 'dirty\n');

        // Act
        const result = await revertRun(ctx, { commits: [c2] });

        // Assert
        expect(result.kind).toBe('reverted');
        expect(await ctx.fs.readUtf8(work(ctx, 'other.txt'))).toBe('dirty\n');
      });
    });
  });

  describe('Given an unstaged change on a path the revert modifies', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'dirty\n');

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [c2] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given an untracked working file the revert would re-create', () => {
    describe('When the reverse merge would overwrite it', () => {
      it('Then refuses with WORKING_TREE_DIRTY', async () => {
        // Arrange — c2 deletes gone.txt; an untracked gone.txt sits on HEAD.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'v1\n');
        await ctx.fs.writeUtf8(work(ctx, 'anchor.txt'), 'x\n');
        await add(ctx, ['gone.txt', 'anchor.txt']);
        await commit(ctx, { message: 'c1 add gone', author: MAIN_AUTHOR });
        await rm(ctx, ['gone.txt']);
        const c2 = await commit(ctx, { message: 'c2 delete gone', author: MAIN_AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'untracked junk\n');

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [c2.id] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a leftover sequencer and an untracked working file the lone revert would re-create', () => {
    describe('When run', () => {
      it('Then abort-safety moves to HEAD and the refusal is the same', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'v1\n');
        await ctx.fs.writeUtf8(work(ctx, 'anchor.txt'), 'x\n');
        await add(ctx, ['gone.txt', 'anchor.txt']);
        await commit(ctx, { message: 'c1 add gone', author: MAIN_AUTHOR });
        await rm(ctx, ['gone.txt']);
        const c2 = await commit(ctx, { message: 'c2 delete gone', author: MAIN_AUTHOR });
        await writeAbortSafety(ctx, 'f'.repeat(40) as ObjectId);
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'untracked junk\n');

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [c2.id] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await readAbortSafety(ctx)).toBe(c2.id);
      });
    });
  });

  describe('Given a merge commit', () => {
    describe('When reverting it without a mainline', () => {
      it('Then refuses with REVERT_MERGE_NO_MAINLINE and persists no state', async () => {
        // Arrange — build a real two-parent merge commit on a side branch, then
        // revert it by oid from a clean `main`.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'a\n');
        await add(ctx, ['base.txt']);
        const base = await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'f\n');
        await add(ctx, ['feat.txt']);
        await commit(ctx, { message: 'feat commit', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'side', startPoint: base.id });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(work(ctx, 'side.txt'), 's\n');
        await add(ctx, ['side.txt']);
        await commit(ctx, { message: 'side commit', author: MAIN_AUTHOR });
        await checkout(ctx, { rev: 'feature' });
        const m = await mergeRun(ctx, { rev: 'side' });
        if (m.kind !== 'merge') throw new Error('seed: expected a merge commit');
        await checkout(ctx, { rev: 'main' });

        // Act
        let caught: TsgitError | undefined;
        try {
          await revertRun(ctx, { commits: [m.id] });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert — assert the offending commit too (kills the wrong-oid mutant).
        expect(caught?.data.code).toBe('REVERT_MERGE_NO_MAINLINE');
        if (caught?.data.code === 'REVERT_MERGE_NO_MAINLINE') {
          expect(caught.data.commit).toBe(m.id);
        }
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given an invalid repository state', () => {
    describe('When revertRun hits a precondition guard', () => {
      it.each([
        {
          label: 'the branch is unborn',
          code: 'NO_INITIAL_COMMIT',
          arrange: async (): Promise<{ ctx: Context; commits: ReadonlyArray<string> }> => {
            const ctx = createMemoryContext();
            await init(ctx);
            await setUser(ctx);
            return { ctx, commits: ['HEAD'] };
          },
        },
        {
          label: 'the index holds a staged change',
          code: 'WORKING_TREE_DIRTY',
          arrange: async (): Promise<{ ctx: Context; commits: ReadonlyArray<string> }> => {
            const { ctx, c2 } = await seedLinear();
            await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'dirty\n');
            await add(ctx, ['f.txt']);
            return { ctx, commits: [c2] };
          },
        },
      ])('Then refuses with $code ($label)', async ({ code, arrange }) => {
        // Arrange
        const { ctx, commits } = await arrange();

        // Act
        const result = await codeOf(() => revertRun(ctx, { commits }));

        // Assert
        expect(result).toBe(code);
      });
    });
  });
  describe('Given a clean index and a leftover MERGE_HEAD', () => {
    describe('When a revert runs', () => {
      it('Then it commits with one parent and MERGE_HEAD stays', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedLinear();
        await writeMergeHeads(ctx, [c1]);
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: ['HEAD'] });

        // Assert
        const created = result.kind === 'reverted' ? result.commits[0]?.created : undefined;
        expect((await readCommit(ctx, created as ObjectId)).parents).toEqual([c2]);
        expect(await exists(ctx, 'MERGE_HEAD')).toBe(true);
      });
    });
  });

  describe('Given a clean index, CHERRY_PICK_HEAD and MERGE_MSG', () => {
    describe('When a revert runs', () => {
      it('Then it commits and both files are gone', async () => {
        // Arrange
        const { ctx, c1 } = await seedLinear();
        await writeCherryPickHead(ctx, c1);
        await writeMergeMsg(ctx, 'stale\n');
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: ['HEAD'] });

        // Assert
        expect(result.kind).toBe('reverted');
        expect(await exists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await exists(ctx, 'MERGE_MSG')).toBe(false);
      });
    });
  });

  describe('Given a clean index and REVERT_HEAD', () => {
    describe('When a revert runs', () => {
      it('Then it commits and REVERT_HEAD stays', async () => {
        // Arrange
        const { ctx, c1 } = await seedLinear();
        await writeRevertHead(ctx, c1);
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: ['HEAD'] });

        // Assert
        expect(result.kind).toBe('reverted');
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(true);
      });
    });
  });

  describe('Given a rebase in progress', () => {
    describe('When a revert runs', () => {
      it('Then it throws OPERATION_IN_PROGRESS for the rebase', async () => {
        // Arrange
        const { ctx } = await seedLinear();
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/rebase-merge/head-name`, 'refs/heads/main\n');
        const sut = revertRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: ['HEAD'] }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'rebase' });
      });
    });
  });

  describe('Given a sequencer todo whose first command is revert and no marker', () => {
    const TODO_ENTRY_SUBJECT = 'left over';

    describe('When a sequence runs', () => {
      it('Then it throws OPERATION_IN_PROGRESS, HEAD has not moved and the todo is unchanged', async () => {
        // Arrange
        const { ctx, c1 } = await seedLinear();
        await writeSequencerTodo(ctx, [
          { command: 'revert', oid: c1, subject: TODO_ENTRY_SUBJECT },
        ]);
        const todoBefore = await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`);
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = revertRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: ['HEAD', 'HEAD~1'] }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'revert' });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(todoBefore);
      });
    });

    describe('When a single revert runs', () => {
      it('Then it commits and the sequencer directory stays', async () => {
        // Arrange
        const { ctx, c1 } = await seedLinear();
        await writeSequencerTodo(ctx, [
          { command: 'revert', oid: c1, subject: TODO_ENTRY_SUBJECT },
        ]);
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: ['HEAD'] });

        // Assert
        const created = result.kind === 'reverted' ? result.commits[0]?.created : undefined;
        expect(await exists(ctx, 'sequencer/todo')).toBe(true);
        expect(await readAbortSafety(ctx)).toBe(created);
      });
    });
  });
});

/** main: c1 base, then c2/c3/c4 each add a distinct file. Returns ctx + ids. */
const seedFourFiles = async (): Promise<{
  ctx: Context;
  c1: ObjectId;
  c2: ObjectId;
  c3: ObjectId;
  c4: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'f1.txt'), '1\n');
  await add(ctx, ['f1.txt']);
  const c1 = await commit(ctx, { message: 'c1 add f1', author: MAIN_AUTHOR });
  const ids: ObjectId[] = [];
  for (const n of [2, 3, 4]) {
    await ctx.fs.writeUtf8(work(ctx, `f${n}.txt`), `${n}\n`);
    await add(ctx, [`f${n}.txt`]);
    ids.push((await commit(ctx, { message: `c${n} add f${n}`, author: MAIN_AUTHOR })).id);
  }
  return { ctx, c1: c1.id, c2: ids[0] as ObjectId, c3: ids[1] as ObjectId, c4: ids[2] as ObjectId };
};

describe('revertRun — HEAD through a chain of symbolic refs', () => {
  describe('Given HEAD -> refs/heads/s -> refs/heads/x', () => {
    describe('When revertRun reverts the tip', () => {
      it('Then x advances to the revert commit, s stays symbolic, and both x and HEAD log the move', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await branchCreate(ctx, { name: 'x' });
        await checkout(ctx, { rev: 'x' });
        await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, 'refs/heads/x' as RefName);
        await writeSymbolicRef(ctx, 'HEAD' as RefName, 'refs/heads/s' as RefName);

        // Act
        const result = await revertRun(ctx, { commits: ['HEAD'] });

        // Assert
        expect(result.kind).toBe('reverted');
        const createdId =
          result.kind === 'reverted' ? (result.commits[0]?.created as ObjectId) : undefined;
        const store = getRefStore(ctx);
        const xValue = await store.resolveDirect('refs/heads/x' as RefName);
        expect(xValue).toEqual({ kind: 'direct', id: createdId });
        const sValue = await store.resolveDirect('refs/heads/s' as RefName);
        expect(sValue).toEqual({ kind: 'symbolic', target: 'refs/heads/x' });
        const xLog = await readReflog(ctx, 'refs/heads/x' as RefName);
        expect(xLog[xLog.length - 1]?.oldId).toBe(c2);
        expect(xLog[xLog.length - 1]?.newId).toBe(createdId);
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog[headLog.length - 1]?.oldId).toBe(c2);
        expect(headLog[headLog.length - 1]?.newId).toBe(createdId);
      });
    });
  });
});

describe('revert range and sequencer', () => {
  describe('Given a clean A..B range', () => {
    describe('When reverting it', () => {
      it('Then reverts every commit newest-first and leaves no sequencer', async () => {
        // Arrange
        const { ctx, c1, c2, c3, c4 } = await seedFourFiles();

        // Act
        const result = await revertRun(ctx, { commits: [`${c1}..HEAD`] });

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits.map((c) => c.source)).toEqual([c4, c3, c2]);
        expect(await ctx.fs.exists(work(ctx, 'f1.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'f2.txt'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'f3.txt'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'f4.txt'))).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given a range whose newest revert conflicts', () => {
    describe('When reverting it', () => {
      it('Then stops with REVERT_HEAD and a git-faithful sequencer dir', async () => {
        // Arrange — c4 (not reverted) re-edits the line c3 touched, so reverting
        // c3 conflicts. Revert c1..c3 = {c2, c3} newest-first → c3 stops first.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nb\n');
        await add(ctx, ['f.txt']);
        const c1 = (await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB2\n');
        await add(ctx, ['f.txt']);
        const c2 = (await commit(ctx, { message: 'c2 line2', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'A3\nB2\n');
        await add(ctx, ['f.txt']);
        const c3 = (await commit(ctx, { message: 'c3 line1', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'A4\nB2\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c4 line1 again', author: MAIN_AUTHOR });
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act
        const result = await revertRun(ctx, { commits: [`${c1}..${c3}`] });

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.commit).toBe(c3);
        expect(result.remaining).toBe(1);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).toBe(`${c3}\n`);
        const todo = await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`);
        expect(todo).toBe(`revert ${c3.slice(0, 7)} c3 line1\nrevert ${c2.slice(0, 7)} c2 line2\n`);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/head`)).toBe(`${head}\n`);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/abort-safety`)).toBe(`${head}\n`);
        expect(await exists(ctx, 'sequencer/opts')).toBe(false);
      });
    });
  });

  describe('Given a one-commit range whose revert conflicts', () => {
    describe('When reverting it', () => {
      it('Then it still starts a sequence — only a lone plain commit-ish skips the sequencer', async () => {
        // Arrange — c3 re-edits the line c2 touched, so reverting c2 conflicts
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nb\n');
        await add(ctx, ['f.txt']);
        const c1 = (await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB2\n');
        await add(ctx, ['f.txt']);
        const c2 = (await commit(ctx, { message: 'c2 line2', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c3 line2 again', author: MAIN_AUTHOR });

        // Act
        const result = await revertRun(ctx, { commits: [`${c1}..${c2}`] });

        // Assert
        expect(result.kind).toBe('conflict');
        const todo = await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`);
        expect(todo).toBe(`revert ${c2.slice(0, 7)} c2 line2\n`);
      });
    });
  });

  describe('Given a range that names no commit', () => {
    describe('When reverting it', () => {
      it('Then it refuses with EMPTY_COMMIT_SET and starts no sequence', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();

        // Act
        let caught: unknown;
        try {
          await revertRun(ctx, { commits: [`${c2}..${c2}`] });
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'EMPTY_COMMIT_SET' });
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given a multi-arg revert where a later commit is already undone', () => {
    describe('When the second revert is empty', () => {
      it('Then stops empty with the sequencer persisted and no REVERT_HEAD', async () => {
        // Arrange — reverting c6 commits; c2 is already undone, so its revert is empty.
        const { ctx, c2, c6 } = await seedUndone();

        // Act
        const result = await revertRun(ctx, { commits: [c6, c2] });

        // Assert
        expect(result.kind).toBe('empty');
        if (result.kind !== 'empty') throw new Error('expected empty');
        expect(result.commit).toBe(c2);
        expect(result.remaining).toBe(0);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(true);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(
          `revert ${c2.slice(0, 7)} c2 mid\n`,
        );
      });
    });
  });

  describe('Given a range containing a merge commit', () => {
    describe('When reverting it', () => {
      it('Then reverts the newer commits, stops at the merge with sequencer state', async () => {
        // Arrange — main: c1 → mergeRun(side) → top. Revert c1..HEAD reverts top,
        // then stops at the merge.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'a\n');
        await add(ctx, ['base.txt']);
        const c1 = await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'side', startPoint: c1.id });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(work(ctx, 'side.txt'), 's\n');
        await add(ctx, ['side.txt']);
        await commit(ctx, { message: 'side commit', author: MAIN_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'main.txt'), 'm\n');
        await add(ctx, ['main.txt']);
        await commit(ctx, { message: 'main commit', author: MAIN_AUTHOR });
        const m = await mergeRun(ctx, { rev: 'side' });
        if (m.kind !== 'merge') throw new Error('seed: expected a merge commit');
        await ctx.fs.writeUtf8(work(ctx, 'top.txt'), 't\n');
        await add(ctx, ['top.txt']);
        const top = await commit(ctx, { message: 'top commit', author: MAIN_AUTHOR });

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [`${c1.id}..HEAD`] }));

        // Assert
        expect(code).toBe('REVERT_MERGE_NO_MAINLINE');
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(true);
        const todo = await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`);
        expect(todo.split('\n')[0]?.startsWith(`revert ${m.id.slice(0, 7)} `)).toBe(true);
        // the `top` revert committed before the merge stop advanced HEAD past top
        const newHead = await resolveRef(ctx, 'refs/heads/main' as RefName);
        expect((await readCommit(ctx, newHead)).parents).toEqual([top.id]);
      });
    });
  });

  describe('Given an unsupported revision form', () => {
    describe('When the arg uses symmetric syntax', () => {
      it('Then refuses with INVALID_OPTION rather than mis-expanding', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedLinear();
        const arg = `${c1}...${c2}`;

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [arg] }));

        // Assert
        expect(code).toBe('INVALID_OPTION');
      });
    });

    describe('When the only arg is an exclusion', () => {
      it('Then refuses with EMPTY_COMMIT_SET, as git finds nothing to revert', async () => {
        // Arrange
        const { ctx, c1 } = await seedLinear();
        const sut = revertRun;

        // Act
        const code = await codeOf(() => sut(ctx, { commits: [`^${c1}`] }));

        // Assert
        expect(code).toBe('EMPTY_COMMIT_SET');
      });
    });
  });
});

/** Seed a stopped single-revert conflict: revert c2 conflicts vs c3 (HEAD). */
const seedConflictStop = async (): Promise<{ ctx: Context; c1: ObjectId; c2: ObjectId }> => {
  const { ctx, c1, c2 } = await seedLinear();
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
  await add(ctx, ['f.txt']);
  await commit(ctx, { message: 'c3 top', author: MAIN_AUTHOR });
  const stop = await revertRun(ctx, { commits: [c2] });
  if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict stop');
  return { ctx, c1, c2 };
};

describe('revert continue — HEAD through a chain of symbolic refs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a resolved single-revert conflict and HEAD -> refs/heads/s -> refs/heads/main', () => {
    describe('When continue commits the resolution', () => {
      it('Then main, s and HEAD each log the revert from the pre-revert id', async () => {
        // Arrange
        freezeClock();
        const { ctx } = await seedConflictStop();
        const ourId = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await chainHeadThroughS(ctx, 'refs/heads/main');
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await revertContinue(ctx);

        // Assert
        const created = result.kind === 'reverted' ? result.commits[0]?.created : undefined;
        const line = `${ourId} ${created} Vera <vera@x> ${FROZEN_SECONDS} +0000\tcommit: Revert "c2 mid"`;
        expect(await lastReflogLine(ctx, 'refs/heads/main')).toBe(line);
        expect(await lastReflogLine(ctx, 'refs/heads/s')).toBe(line);
        expect(await lastReflogLine(ctx, 'HEAD')).toBe(line);
      });
    });
  });
});

describe('revert continue', () => {
  describe('Given a resolved single-revert conflict', () => {
    describe('When continue runs', () => {
      it('Then commits the resolution with a plain `commit:` reflog and clears the state', async () => {
        // Arrange
        const { ctx, c2 } = await seedConflictStop();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await revertContinue(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits.map((c) => c.source)).toEqual([c2]);
        const reflog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(reflog.at(-1)?.message).toBe('commit: Revert "c2 mid"');
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'MERGE_MSG')).toBe(false);
        const created = result.commits[0]?.created as ObjectId;
        expect((await readCommit(ctx, created)).parents).toHaveLength(1);
      });
    });
  });

  describe('Given a resolved range-revert conflict with more to do', () => {
    describe('When continue runs', () => {
      it('Then commits the resolution then reverts the remaining commits', async () => {
        // Arrange — c2 edits g.txt, c3 edits f.txt, c4 re-edits f.txt so
        // reverting c3 conflicts. The remaining c2 revert touches only g.txt and
        // applies cleanly. Range c1..c3 = {c3, c2} newest-first.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'base\n');
        await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g1\n');
        await add(ctx, ['f.txt', 'g.txt']);
        const c1 = (await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g2\n');
        await add(ctx, ['g.txt']);
        const c2 = (await commit(ctx, { message: 'c2 edit g', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f3\n');
        await add(ctx, ['f.txt']);
        const c3 = (await commit(ctx, { message: 'c3 edit f', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f4\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c4 re-edit f', author: MAIN_AUTHOR });
        const stop = await revertRun(ctx, { commits: [`${c1}..${c3}`] });
        if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict');
        // Resolve by accepting the c3 revert (f → base): a real tree change, so
        // the finalised commit is non-empty.
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'base\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await revertContinue(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits.map((c) => c.source)).toEqual([c3, c2]);
        expect(await ctx.fs.readUtf8(work(ctx, 'g.txt'))).toBe('g1\n');
        expect(await exists(ctx, 'sequencer')).toBe(false);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });
  });

  describe('Given a revert conflict resolved to no net change', () => {
    describe('When continue runs', () => {
      it('Then re-stops empty and keeps REVERT_HEAD', async () => {
        // Arrange — resolve the conflict back to the current HEAD content.
        const { ctx, c2 } = await seedConflictStop();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await revertContinue(ctx);

        // Assert
        expect(result.kind).toBe('empty');
        if (result.kind !== 'empty') throw new Error('expected empty');
        expect(result.commit).toBe(c2);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).toBe(`${c2}\n`);
      });
    });
  });

  describe('Given a multi-revert stopped at an empty commit', () => {
    describe('When continue runs', () => {
      it('Then drops the empty revert and finishes, clearing the sequencer', async () => {
        // Arrange — `revert c6 c2`: first commits, second stops empty.
        const { ctx, c2, c6 } = await seedUndone();
        const stop = await revertRun(ctx, { commits: [c6, c2] });
        if (stop.kind !== 'empty') throw new Error('seed: expected empty stop');

        // Act
        const result = await revertContinue(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits).toEqual([]);
        expect(await exists(ctx, 'sequencer')).toBe(false);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });
  });

  describe('Given nothing in progress', () => {
    describe('When continue runs', () => {
      it('Then refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedLinear();

        // Act
        const code = await codeOf(() => revertContinue(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When continue runs', () => {
      it('Then refuses with UNSUPPORTED_OPERATION', async () => {
        // Arrange
        const { ctx, c2 } = await seedConflictStop();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/HEAD`, `${head}\n`);
        void c2;

        // Act
        const code = await codeOf(() => revertContinue(ctx));

        // Assert
        expect(code).toBe('UNSUPPORTED_OPERATION');
      });
    });
  });
});

/**
 * Seed a stopped range revert: c2 edits g.txt, c3 edits f.txt, c4 re-edits f.txt
 * so reverting c3 conflicts. `revert c1..c3` stops at c3 (todo [c3, c2]).
 */
const seedRangeConflictStop = async (): Promise<{
  ctx: Context;
  c2: ObjectId;
  c3: ObjectId;
  preSeqHead: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'base\n');
  await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g1\n');
  await add(ctx, ['f.txt', 'g.txt']);
  const c1 = (await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR })).id;
  await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g2\n');
  await add(ctx, ['g.txt']);
  const c2 = (await commit(ctx, { message: 'c2 edit g', author: MAIN_AUTHOR })).id;
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f3\n');
  await add(ctx, ['f.txt']);
  const c3 = (await commit(ctx, { message: 'c3 edit f', author: MAIN_AUTHOR })).id;
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f4\n');
  await add(ctx, ['f.txt']);
  const preSeqHead = (await commit(ctx, { message: 'c4 re-edit f', author: MAIN_AUTHOR })).id;
  const stop = await revertRun(ctx, { commits: [`${c1}..${c3}`] });
  if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict');
  return { ctx, c2, c3, preSeqHead };
};

describe('revert skip', () => {
  describe('Given a mid-range conflict stop', () => {
    describe('When skip runs', () => {
      it('Then drops the conflicted revert and reverts the rest', async () => {
        // Arrange
        const { ctx, c2 } = await seedRangeConflictStop();

        // Act
        const result = await revertSkip(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits.map((c) => c.source)).toEqual([c2]);
        expect(await ctx.fs.readUtf8(work(ctx, 'g.txt'))).toBe('g1\n');
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('f4\n'); // c3 revert discarded
        expect(await exists(ctx, 'sequencer')).toBe(false);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });
  });

  describe('Given a lone single-revert conflict', () => {
    describe('When skip runs', () => {
      it('Then clears all state and reverts nothing', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();

        // Act
        const result = await revertSkip(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits).toEqual([]);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'MERGE_MSG')).toBe(false);
      });
    });
  });

  describe('Given a stopped revert whose next todo id names no object', () => {
    describe('When skip runs', () => {
      it('Then it refuses the todo after dropping the stopped revert', async () => {
        // Arrange
        const { ctx, c3 } = await seedRangeConflictStop();
        const todo = `revert ${c3} c3 edit f\nrevert deadbeef gone\n`;
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/todo`, todo);
        const sut = revertSkip;

        // Act
        const code = await codeOf(() => sut(ctx));

        // Assert
        expect(code).toBe('INVALID_SEQUENCER_TODO');
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('f4\n');
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(todo);
      });
    });
  });

  describe('Given a stopped cherry-pick', () => {
    describe('When a revert skip or continue runs', () => {
      it.each([
        { step: 'skip', run: revertSkip, code: 'NO_OPERATION_IN_PROGRESS', operation: 'revert' },
        {
          step: 'continue',
          run: revertContinue,
          code: 'OPERATION_IN_PROGRESS',
          operation: 'cherry-pick',
        },
      ])('Then $step refuses with $code', async ({ run, code, operation }) => {
        // Arrange
        const { ctx, c3 } = await seedRangeConflictStop();
        await ctx.fs.rm(`${gitDir(ctx)}/REVERT_HEAD`);
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/todo`, `pick ${c3} c3 edit f\n`);
        const sut = run;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code, operation });
      });
    });
  });

  describe('Given nothing in progress', () => {
    describe('When skip runs', () => {
      it('Then refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedLinear();

        // Act
        const code = await codeOf(() => revertSkip(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('revert abort', () => {
  describe('Given a lone single-revert conflict', () => {
    describe('When abort runs', () => {
      it('Then HEAD records `reset: moving to`, the branch reflog is unchanged (no-move skip), and state is cleared', async () => {
        // Arrange — a lone conflict never moves the branch, so the abort reset is a
        // no-op on it: git records `reset: moving to <oid>` on the HEAD symref only.
        const { ctx, c2 } = await seedConflictStop();
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const branchBefore = (await readReflog(ctx, 'refs/heads/main' as RefName)).at(-1)?.message;

        // Act
        const result = await revertAbort(ctx);

        // Assert
        expect(result.head).toBe(head);
        expect(result.branch).toBe('refs/heads/main');
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog.at(-1)?.message).toBe(`reset: moving to ${head}`);
        const branchLog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(branchLog.at(-1)?.message).toBe(branchBefore);
        expect(branchLog.at(-1)?.message).not.toBe(`reset: moving to ${head}`);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('a\nB3\nc\n'); // markers gone
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
        expect(await exists(ctx, 'MERGE_MSG')).toBe(false);
        void c2;
      });
    });
  });

  describe('Given a sequence that committed earlier reverts before stopping', () => {
    describe('When abort runs', () => {
      it('Then resets to the pre-sequence HEAD, undoing the committed reverts', async () => {
        // Arrange — main: c1 → mergeRun(side) → top. `revert c1..HEAD` reverts top
        // then stops at the merge; abort must rewind past the top revert.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'a\n');
        await add(ctx, ['base.txt']);
        const c1 = await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'side', startPoint: c1.id });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(work(ctx, 'side.txt'), 's\n');
        await add(ctx, ['side.txt']);
        await commit(ctx, { message: 'side commit', author: MAIN_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'main.txt'), 'm\n');
        await add(ctx, ['main.txt']);
        await commit(ctx, { message: 'main commit', author: MAIN_AUTHOR });
        await mergeRun(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(work(ctx, 'top.txt'), 't\n');
        await add(ctx, ['top.txt']);
        const top = (await commit(ctx, { message: 'top commit', author: MAIN_AUTHOR })).id;
        const code = await codeOf(() => revertRun(ctx, { commits: [`${c1.id}..HEAD`] }));
        if (code !== 'REVERT_MERGE_NO_MAINLINE') throw new Error('seed: expected merge stop');

        // Act
        const result = await revertAbort(ctx);

        // Assert
        expect(result.head).toBe(top); // pre-sequence HEAD, not the top-revert commit
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(top);
        expect(await ctx.fs.exists(work(ctx, 'top.txt'))).toBe(true); // top revert undone
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given nothing in progress', () => {
    describe('When abort runs', () => {
      it('Then refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedLinear();

        // Act
        const code = await codeOf(() => revertAbort(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('bindRevertNamespace', () => {
  describe('Given the bound namespace', () => {
    describe('When each verb is called', () => {
      it('Then it runs the guard and forwards to the command', async () => {
        // Arrange
        const { ctx } = await seedLinear();
        let guarded = 0;
        const ns = bindRevertNamespace(ctx, () => {
          guarded += 1;
        });

        // Act
        const run = await ns.run({ commits: ['HEAD'] });

        // Assert — run forwarded; the other verbs forward + throw (nothing in progress)
        expect(run.kind).toBe('reverted');
        await expect(ns.continue()).rejects.toThrow();
        await expect(ns.skip()).rejects.toThrow();
        await expect(ns.abort()).rejects.toThrow();
        expect(guarded).toBe(4);
        expect(Object.isFrozen(ns)).toBe(true);
      });
    });
  });
});

describe('revert no-commit (-n)', () => {
  describe('Given multiple commits reverted with --no-commit', () => {
    describe('When run', () => {
      it('Then accumulates the reverse changes in the index/worktree without committing', async () => {
        // Arrange
        const { ctx, c2 } = await seedFourFiles();
        const headBefore = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act — revert c3 and c4 (range c2..HEAD), no commit.
        const result = await revertRun(ctx, { commits: [`${c2}..HEAD`], noCommit: true });

        // Assert
        expect(result.kind).toBe('no-commit');
        if (result.kind !== 'no-commit') throw new Error('expected no-commit');
        expect(result.sources).toHaveLength(2);
        expect(await ctx.fs.exists(work(ctx, 'f3.txt'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'f4.txt'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'f2.txt'))).toBe(true);
        // HEAD is unmoved and no new commit was created.
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(headBefore);
        expect((await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).trim()).toBe(
          result.sources.at(-1),
        );
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given --no-commit and a staged change on a path the revert does not touch', () => {
    describe('When run', () => {
      it('Then stages the revert next to the unrelated staged change', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(work(ctx, 'other.txt'), 'staged\n');
        await add(ctx, ['other.txt']);

        // Act
        const result = await revertRun(ctx, { commits: [c2], noCommit: true });

        // Assert
        expect(result.kind).toBe('no-commit');
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).toEqual(['f.txt', 'other.txt']);
        expect((await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).trim()).toBe(c2);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`)).toBe(
          `Revert "c2 mid"\n\nThis reverts commit ${c2}.\n`,
        );
      });
    });
  });

  describe('Given a clean no-commit revert', () => {
    describe('When it returns', () => {
      it('Then REVERT_HEAD names the reverted commit, and revertContinue commits the draft', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await revertRun(ctx, { commits: [c2], noCommit: true });
        const sut = revertContinue;

        // Act
        const marker = (await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).trim();
        const result = await sut(ctx);

        // Assert
        expect(marker).toBe(c2);
        expect(result.kind).toBe('reverted');
        if (result.kind !== 'reverted') throw new Error('expected reverted');
        expect(result.commits.map((c) => c.source)).toEqual([c2]);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });
  });

  describe('Given a conflicting revert with --no-commit', () => {
    describe('When run', () => {
      it('Then returns a conflict, with REVERT_HEAD and the draft with its # Conflicts: block', async () => {
        // Arrange — c3 makes reverting c2 conflict.
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c3 top', author: MAIN_AUTHOR });

        // Act
        const result = await revertRun(ctx, { commits: [c2], noCommit: true });

        // Assert
        expect(result.kind).toBe('conflict');
        expect((await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).trim()).toBe(c2);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`)).toBe(
          `Revert "c2 mid"\n\nThis reverts commit ${c2}.\n\n# Conflicts:\n#\tf.txt\n`,
        );
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given a merge commit reverted with --no-commit', () => {
    describe('When run', () => {
      it('Then refuses with REVERT_MERGE_NO_MAINLINE', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'a\n');
        await add(ctx, ['base.txt']);
        const base = await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'f\n');
        await add(ctx, ['feat.txt']);
        await commit(ctx, { message: 'feat commit', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'side', startPoint: base.id });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(work(ctx, 'side.txt'), 's\n');
        await add(ctx, ['side.txt']);
        await commit(ctx, { message: 'side commit', author: MAIN_AUTHOR });
        await checkout(ctx, { rev: 'feature' });
        const m = await mergeRun(ctx, { rev: 'side' });
        if (m.kind !== 'merge') throw new Error('seed: expected a merge commit');
        await checkout(ctx, { rev: 'main' });

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [m.id], noCommit: true }));

        // Assert
        expect(code).toBe('REVERT_MERGE_NO_MAINLINE');
      });
    });
  });

  describe('Given an untracked file the --no-commit revert would re-create', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'v1\n');
        await ctx.fs.writeUtf8(work(ctx, 'anchor.txt'), 'x\n');
        await add(ctx, ['gone.txt', 'anchor.txt']);
        await commit(ctx, { message: 'c1 add gone', author: MAIN_AUTHOR });
        await rm(ctx, ['gone.txt']);
        const c2 = await commit(ctx, { message: 'c2 delete gone', author: MAIN_AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'untracked junk\n');

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [c2.id], noCommit: true }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a leftover sequencer and an untracked file the --no-commit revert would re-create', () => {
    describe('When run', () => {
      it('Then abort-safety moves to HEAD', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'v1\n');
        await ctx.fs.writeUtf8(work(ctx, 'anchor.txt'), 'x\n');
        await add(ctx, ['gone.txt', 'anchor.txt']);
        await commit(ctx, { message: 'c1 add gone', author: MAIN_AUTHOR });
        await rm(ctx, ['gone.txt']);
        const c2 = await commit(ctx, { message: 'c2 delete gone', author: MAIN_AUTHOR });
        await writeAbortSafety(ctx, 'f'.repeat(40) as ObjectId);
        await ctx.fs.writeUtf8(work(ctx, 'gone.txt'), 'untracked junk\n');

        // Act
        const code = await codeOf(() => revertRun(ctx, { commits: [c2.id], noCommit: true }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await readAbortSafety(ctx)).toBe(c2.id);
      });
    });
  });
});

describe('revert observable surfaces', () => {
  const dataOf = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
    try {
      await run();
      throw new Error('expected a throw');
    } catch (err) {
      return (err as TsgitError).data as unknown as Record<string, unknown>;
    }
  };
  const makeBare = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    return asBareContext(ctx);
  };

  describe('Given a bare repository', () => {
    describe.each([
      ['run', (ctx: Context) => revertRun(ctx, { commits: ['x'] }), 'revert'],
      ['continue', (ctx: Context) => revertContinue(ctx), 'revert --continue'],
      ['skip', (ctx: Context) => revertSkip(ctx), 'revert --skip'],
      ['abort', (ctx: Context) => revertAbort(ctx), 'revert --abort'],
    ])('When %s runs', (_verb, call, operation) => {
      it(`Then it refuses with WORK_TREE_REQUIRED for "${operation}"`, async () => {
        // Arrange
        const ctx = await makeBare();

        // Act
        const data = await dataOf(() => call(ctx));

        // Assert
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe(operation);
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When run', () => {
      it('Then UNSUPPORTED_OPERATION names the run operation and reason', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/HEAD`, `${c2}\n`);

        // Act
        const data = await dataOf(() => revertRun(ctx, { commits: [c2] }));

        // Assert
        expect(data.code).toBe('UNSUPPORTED_OPERATION');
        expect(data.operation).toBe('revert');
        expect(data.reason).toBe('cannot revert with detached HEAD');
      });
    });

    describe('When continue runs mid-revert', () => {
      it('Then UNSUPPORTED_OPERATION names the continue operation and reason', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/HEAD`, `${head}\n`);

        // Act
        const data = await dataOf(() => revertContinue(ctx));

        // Assert
        expect(data.operation).toBe('revert --continue');
        expect(data.reason).toBe('cannot continue with detached HEAD');
      });
    });

    describe('When skip runs mid-revert', () => {
      it('Then UNSUPPORTED_OPERATION names the skip operation and the generic reason', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/HEAD`, `${head}\n`);

        // Act
        const data = await dataOf(() => revertSkip(ctx));

        // Assert
        expect(data.operation).toBe('revert --skip');
        expect(data.reason).toBe('cannot run with detached HEAD');
      });
    });

    describe('When abort runs mid-revert', () => {
      it('Then UNSUPPORTED_OPERATION names the abort operation', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/HEAD`, `${head}\n`);

        // Act
        const data = await dataOf(() => revertAbort(ctx));

        // Assert
        expect(data.code).toBe('UNSUPPORTED_OPERATION');
        expect(data.operation).toBe('revert --abort');
        expect(data.reason).toBe('cannot run with detached HEAD');
      });
    });
  });

  describe('Given an unsupported revision form', () => {
    describe.each([['symmetric', 'aaaaaaa...bbbbbbb']])(
      'When run with %s syntax',
      (_label, arg) => {
        it('Then INVALID_OPTION names the `commits` option and echoes the form', async () => {
          // Arrange
          const { ctx } = await seedLinear();

          // Act
          const data = await dataOf(() => revertRun(ctx, { commits: [arg] }));

          // Assert
          expect(data.code).toBe('INVALID_OPTION');
          expect(data.option).toBe('commits');
          expect(data.reason).toContain(arg);
        });
      },
    );
  });

  describe('Given an unresolved index on continue', () => {
    describe('When continue runs', () => {
      it('Then MERGE_HAS_CONFLICTS lists the still-conflicted path', async () => {
        // Arrange — leave the conflict markers / stage>0 entries in place.
        const { ctx } = await seedConflictStop();

        // Act
        const data = await dataOf(() => revertContinue(ctx));

        // Assert
        expect(data.code).toBe('MERGE_HAS_CONFLICTS');
        expect(data.paths).toContain('f.txt');
      });
    });
  });

  describe('Given a multi-arg revert with two trailing empty reverts', () => {
    describe('When continue acknowledges the first empty', () => {
      it('Then it drops only the leading empty and stops again at the next', async () => {
        // Arrange — `revert c6 c2 c4`: first commits, second stops empty.
        const { ctx, c2, c4, c6 } = await seedUndone();
        const first = await revertRun(ctx, { commits: [c6, c2, c4] });
        if (first.kind !== 'empty') throw new Error('seed: expected an empty stop');

        // Act — continue drops this empty but must stop at the third (also empty).
        const result = await revertContinue(ctx);

        // Assert — a faithful drop-then-stop, not a drop-all.
        expect(result.kind).toBe('empty');
        expect(await exists(ctx, 'sequencer')).toBe(true);
      });
    });
  });

  describe('Given a multi-commit revert with --no-commit where the first conflicts', () => {
    describe('When run', () => {
      it('Then the conflict reports the remaining count', async () => {
        // Arrange — revert c2 then c1 with -n; the first conflicts vs c3.
        const { ctx, c1, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c3 top', author: MAIN_AUTHOR });

        // Act
        const result = await revertRun(ctx, { commits: [c2, c1], noCommit: true });

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.remaining).toBe(1);
      });
    });
  });
});

describe('revert mutation-hardening surfaces', () => {
  const dataOf = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
    try {
      await run();
      throw new Error('expected a throw');
    } catch (err) {
      return (err as TsgitError).data as unknown as Record<string, unknown>;
    }
  };

  describe('Given the branch ref is corrupt', () => {
    describe('When run resolves HEAD', () => {
      it('Then it rethrows the resolve error rather than masking it as NO_INITIAL_COMMIT', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/refs/heads/main`, 'not-a-valid-oid\n');

        // Act
        const data = await dataOf(() => revertRun(ctx, { commits: [c2] }));

        // Assert
        expect(data.code).not.toBe('NO_INITIAL_COMMIT');
        expect(data.code).toBe('INVALID_REF');
      });
    });
  });

  describe('Given a conflict resolved against an emptied MERGE_MSG', () => {
    describe('When continue commits the resolution', () => {
      it('Then it rejects the empty message with EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange — corrupt MERGE_MSG to comments-only, resolve the index.
        const { ctx } = await seedConflictStop();
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/MERGE_MSG`, '# only a comment\n');
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);

        // Act
        const data = await dataOf(() => revertContinue(ctx));

        // Assert
        expect(data.code).toBe('EMPTY_COMMIT_MESSAGE');
      });
    });
  });

  describe('Given a conflict resolved with a deleted MERGE_MSG', () => {
    describe('When continue commits the resolution', () => {
      it('Then the absent draft falls back to an empty message rejected with EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange — delete MERGE_MSG entirely so the draft read returns
        // undefined and the empty-string fallback drives the message; resolve
        // the index to a real change so the finalise reaches the commit path.
        const { ctx } = await seedConflictStop();
        await ctx.fs.rm(`${gitDir(ctx)}/MERGE_MSG`);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);

        // Act
        const code = await codeOf(() => revertContinue(ctx));

        // Assert
        expect(code).toBe('EMPTY_COMMIT_MESSAGE');
      });
    });
  });

  describe('Given a markerless sequencer whose leading revert would conflict', () => {
    const seedMarkerless = async () => {
      const seeded = await seedLinear();
      const { ctx, c2 } = seeded;
      await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
      await add(ctx, ['f.txt']);
      const head = (await commit(ctx, { message: 'c3 top', author: MAIN_AUTHOR })).id;
      await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/head`, `${head}\n`);
      await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/abort-safety`, `${head}\n`);
      await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/todo`, `revert ${c2} c2 mid\n`);
      return { ...seeded, head };
    };

    describe('When continue runs with a clean index', () => {
      it('Then it drops the stopped revert as git does and finishes without reverting it', async () => {
        // Arrange — git's `revert --continue` on the same hand-written state: rc 0, the entry dropped,
        // the sequencer cleared, HEAD and the tree untouched.
        const { ctx, head } = await seedMarkerless();

        // Act
        const result = await revertContinue(ctx);

        // Assert
        expect(result).toEqual({ kind: 'reverted', commits: [] });
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(head);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('a\nB3\nc\n');
        expect(await exists(ctx, 'sequencer')).toBe(false);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });

    describe('When continue runs with a staged change', () => {
      it('Then it refuses naming the staged path and keeps the todo', async () => {
        // Arrange
        const { ctx } = await seedMarkerless();
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
        await add(ctx, ['staged.txt']);

        // Act
        const data = await dataOf(() => revertContinue(ctx));

        // Assert
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        expect(data.localChanges).toEqual(['staged.txt']);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toMatch(/^revert /);
      });
    });
  });

  describe('Given a sequencer todo of only comments', () => {
    describe('When continue runs', () => {
      it('Then it treats the empty work-list as nothing in progress', async () => {
        // Arrange — a present-but-effectively-empty todo, no REVERT_HEAD.
        const { ctx } = await seedLinear();
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/todo`, '# nothing to do\n');

        // Act
        const code = await codeOf(() => revertContinue(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });

  describe('Given a markerless empty stop', () => {
    describe('When skip runs', () => {
      it('Then it drops the empty commit and finishes (no REVERT_HEAD needed)', async () => {
        // Arrange — `revert c6 c2`: first commits, second stops empty (no REVERT_HEAD).
        const { ctx, c2, c6 } = await seedUndone();
        const stop = await revertRun(ctx, { commits: [c6, c2] });
        if (stop.kind !== 'empty') throw new Error('seed: expected empty stop');
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);

        // Act
        const result = await revertSkip(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  /**
   * Build a stopped range whose remaining commit reverts empty: `revert c3 c2`
   * where c3 conflicts (vs c4) and c2 was already reverted (so its re-revert is
   * empty). Resolving c3 and continuing must STOP again at the empty c2, keeping
   * the sequencer — proving onEmpty stays `'stop'` for a resumed source-set run
   * and that the multi-pick sequencer is persisted.
   */
  const seedRangeWithTrailingEmpty = async (): Promise<{
    ctx: Context;
    c2: ObjectId;
    c3: ObjectId;
  }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await setUser(ctx);
    await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'base\n');
    await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g1\n');
    await add(ctx, ['f.txt', 'g.txt']);
    await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
    await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g2\n');
    await add(ctx, ['g.txt']);
    const c2 = (await commit(ctx, { message: 'c2 edit g', author: MAIN_AUTHOR })).id;
    await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f3\n');
    await add(ctx, ['f.txt']);
    const c3 = (await commit(ctx, { message: 'c3 edit f', author: MAIN_AUTHOR })).id;
    await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f4\n');
    await add(ctx, ['f.txt']);
    await commit(ctx, { message: 'c4 re-edit f', author: MAIN_AUTHOR });
    // Revert c2 first so a later revert of it is empty (g already back to g1).
    await revertRun(ctx, { commits: [c2] });
    return { ctx, c2, c3 };
  };

  describe('Given a resolved range whose remaining revert is empty', () => {
    describe('When continue runs', () => {
      it('Then it stops at the empty (not drops it) and keeps the sequencer', async () => {
        // Arrange — `revert c3 c2`: c3 conflicts, c2 is already reverted (empty).
        const { ctx, c2, c3 } = await seedRangeWithTrailingEmpty();
        const stop = await revertRun(ctx, { commits: [c3, c2] });
        if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict');
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'base\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await revertContinue(ctx);

        // Assert — onEmpty stays 'stop'; the multi-pick sequencer is re-persisted
        // with c2 alone at todo[0] (proving multiPick stayed true on the resume).
        expect(result.kind).toBe('empty');
        if (result.kind !== 'empty') throw new Error('expected empty');
        expect(result.commit).toBe(c2);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(
          `revert ${c2.slice(0, 7)} c2 edit g\n`,
        );
      });
    });
  });

  describe('Given a conflict resolved to no change in a range', () => {
    describe('When continue runs', () => {
      it('Then the empty re-stop reports the remaining count from the sequencer', async () => {
        // Arrange — `revert c3 c2`, resolve c3 back to HEAD so it re-stops empty.
        const { ctx, c2, c3 } = await seedRangeWithTrailingEmpty();
        await revertRun(ctx, { commits: [c3, c2] });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'f4\n'); // == HEAD → empty resolution
        await add(ctx, ['f.txt']);

        // Act
        const result = await revertContinue(ctx);

        // Assert
        expect(result.kind).toBe('empty');
        if (result.kind !== 'empty') throw new Error('expected empty');
        expect(result.commit).toBe(c3);
        expect(result.remaining).toBe(1); // c2 still pending after the c3 re-stop
      });
    });
  });

  describe('Given a skip whose resumed revert conflicts again', () => {
    describe('When skip runs', () => {
      it('Then the re-stop persists the sequencer for the next continue', async () => {
        // Arrange — both c2 and c3 conflict; skip c3 → c2 conflicts again.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nb\n');
        await add(ctx, ['f.txt']);
        const c1 = (await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'B1\nb\n');
        await add(ctx, ['f.txt']);
        const c2 = (await commit(ctx, { message: 'c2 line1', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'B1\nB2\n');
        await add(ctx, ['f.txt']);
        const c3 = (await commit(ctx, { message: 'c3 line2', author: MAIN_AUTHOR })).id;
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'C1\nC2\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'c4 both', author: MAIN_AUTHOR });
        const stop = await revertRun(ctx, { commits: [`${c1}..${c3}`] });
        if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict');

        // Act — skip c3; the resumed c2 revert conflicts vs c4 too.
        const result = await revertSkip(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') throw new Error('expected conflict');
        expect(result.commit).toBe(c2);
        // The multi-pick sequencer is re-persisted with c2 alone at todo[0].
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(
          `revert ${c2.slice(0, 7)} c2 line1\n`,
        );
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).toBe(`${c2}\n`);
      });
    });
  });

  describe('Given a skip with a comments-only sequencer todo', () => {
    describe('When skip runs', () => {
      it('Then it treats the empty work-list as nothing in progress', async () => {
        // Arrange — a present-but-effectively-empty todo, no REVERT_HEAD.
        const { ctx } = await seedLinear();
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/todo`, '# nothing to do\n');

        // Act
        const code = await codeOf(() => revertSkip(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });

  describe('Given a --no-commit merge revert that throws after acquiring the lock', () => {
    describe('When a later revert needs the index lock', () => {
      it('Then it acquires it, proving the finally released the lock on the throw path', async () => {
        // Arrange — a merge commit reachable by oid, plus a normal HEAD on main.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'a\n');
        await add(ctx, ['base.txt']);
        const c1 = await commit(ctx, { message: 'c1 base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'f\n');
        await add(ctx, ['feat.txt']);
        await commit(ctx, { message: 'feat commit', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'side', startPoint: c1.id });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(work(ctx, 'side.txt'), 's\n');
        await add(ctx, ['side.txt']);
        await commit(ctx, { message: 'side commit', author: MAIN_AUTHOR });
        await checkout(ctx, { rev: 'feature' });
        const m = await mergeRun(ctx, { rev: 'side' });
        if (m.kind !== 'merge') throw new Error('seed: expected a merge commit');
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'main.txt'), 'm\n');
        await add(ctx, ['main.txt']);
        await commit(ctx, { message: 'c2 on main', author: MAIN_AUTHOR });

        // Act — the -n merge revert throws (after acquiring the index lock).
        const merged = await codeOf(() => revertRun(ctx, { commits: [m.id], noCommit: true }));
        // A later revert must be able to take the lock the first released.
        const second = await revertRun(ctx, { commits: ['HEAD'] });

        // Assert
        expect(merged).toBe('REVERT_MERGE_NO_MAINLINE');
        expect(second.kind).toBe('reverted');
      });
    });
  });
});

describe('Given an alternate that fails to load', () => {
  describe('When revertRun', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx, c2 } = await seedLinear();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = revertRun;

      // Act
      const attempt = sut(ctx, { commits: [c2] });

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When revertContinue', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx } = await seedConflictStop();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = revertContinue;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When revertSkip', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx } = await seedRangeConflictStop();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = revertSkip;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
});

describe('revert AUTO_MERGE lifecycle', () => {
  describe('Given a conflicted revert resolved with `add`', () => {
    describe('When continue commits the resolution', () => {
      it('Then AUTO_MERGE is gone, as the commit git runs removes it', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);
        const sut = revertContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });
});

describe('revertRun — a later revert that fails to run', () => {
  describe('Given an unstaged edit the second revert would overwrite', () => {
    describe('When both commits are reverted', () => {
      it('Then it refuses and leaves the sequencer rescheduled on the second revert', async () => {
        // Arrange
        const { ctx, c3, c4 } = await seedFourFiles();
        await ctx.fs.writeUtf8(work(ctx, 'f3.txt'), 'edited\n');
        const sut = revertRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [c4, c3] }));

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY', localChanges: ['f3.txt'] });
        const todo = await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`);
        expect(todo.split('\n').filter(Boolean)).toEqual([
          expect.stringContaining(`revert ${c3.slice(0, 7)}`),
        ]);
        expect(await exists(ctx, 'sequencer/head')).toBe(true);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });
  });

  describe('Given the same refusal on a single revert', () => {
    describe('When the commit is reverted', () => {
      it('Then no sequencer is left', async () => {
        // Arrange
        const { ctx, c3 } = await seedFourFiles();
        await ctx.fs.writeUtf8(work(ctx, 'f3.txt'), 'edited\n');
        const sut = revertRun;

        // Act
        const code = await codeOf(() => sut(ctx, { commits: [c3] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });
});

describe('Given a staged change and a two-commit revert', () => {
  describe('When run', () => {
    it('Then refuses with WORKING_TREE_DIRTY and keeps the whole todo in the sequencer', async () => {
      // Arrange
      const { ctx, c1, c2 } = await seedLinear();
      await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
      await add(ctx, ['staged.txt']);

      // Act
      const failure = await revertRun(ctx, { commits: [c2, c1] }).catch((e: unknown) => e);

      // Assert
      expect((failure as TsgitError).data.code).toBe('WORKING_TREE_DIRTY');
      expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(
        `revert ${c2.slice(0, 7)} c2 mid\nrevert ${c1.slice(0, 7)} c1 base\n`,
      );
      expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
    });
  });
});

/** The unmerged index a conflicted revert leaves once its own state is gone. */
const leaveUnmergedIndex = async (ctx: Context): Promise<void> => {
  await ctx.fs.rm(`${gitDir(ctx)}/REVERT_HEAD`);
  await ctx.fs.rm(`${gitDir(ctx)}/MERGE_MSG`);
};

describe('Given an unmerged index and a two-commit no-commit revert', () => {
  describe('When run', () => {
    it('Then refuses with WORKING_TREE_DIRTY and keeps the whole todo and the no-commit opts', async () => {
      // Arrange
      const { ctx, c1, c2 } = await seedConflictStop();
      await leaveUnmergedIndex(ctx);

      // Act
      const failure = await revertRun(ctx, { commits: [c2, c1], noCommit: true }).catch(
        (e: unknown) => e,
      );

      // Assert
      expect((failure as TsgitError).data.code).toBe('WORKING_TREE_DIRTY');
      expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toBe(
        `revert ${c2.slice(0, 7)} c2 mid\nrevert ${c1.slice(0, 7)} c1 base\n`,
      );
      expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/opts`)).toBe(
        '[options]\n\tno-commit = true\n',
      );
      expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
    });
  });
});

describe('Given an unmerged index and a single-commit no-commit revert', () => {
  describe('When run', () => {
    it('Then refuses with WORKING_TREE_DIRTY and writes no sequencer', async () => {
      // Arrange
      const { ctx, c2 } = await seedConflictStop();
      await leaveUnmergedIndex(ctx);

      // Act
      const failure = await revertRun(ctx, { commits: [c2], noCommit: true }).catch(
        (e: unknown) => e,
      );

      // Assert
      expect((failure as TsgitError).data.code).toBe('WORKING_TREE_DIRTY');
      expect(await exists(ctx, 'sequencer')).toBe(false);
    });
  });
});

describe('Given a conflicted revert stop', () => {
  describe('When a revert of several revisions runs', () => {
    it('Then it throws WORKING_TREE_DIRTY and sequencer/todo holds the requested reverts', async () => {
      // Arrange
      const { ctx, c1, c2 } = await seedConflictStop();
      const sut = revertRun;

      // Act
      const data = await dataOf(() => sut(ctx, { commits: [c2, c1] }));

      // Assert
      expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY', localChanges: ['f.txt'] });
      const todo = await readSequencerTodo(ctx);
      expect(todo?.map((entry) => [entry.command, entry.oid])).toEqual([
        ['revert', c2],
        ['revert', c1],
      ]);
    });
  });
});

describe('Given a staged change and a single-commit revert', () => {
  describe('When run', () => {
    it('Then refuses with WORKING_TREE_DIRTY and writes no sequencer', async () => {
      // Arrange
      const { ctx, c2 } = await seedLinear();
      await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
      await add(ctx, ['staged.txt']);

      // Act
      const failure = await revertRun(ctx, { commits: [c2] }).catch((e: unknown) => e);

      // Assert
      expect((failure as TsgitError).data.code).toBe('WORKING_TREE_DIRTY');
      expect(await exists(ctx, 'sequencer')).toBe(false);
    });
  });
});

describe('revert resume — a refused --no-commit sequence', () => {
  /** c1 base, c2 mid, c3 top, c4 adds g.txt; a conflicted `revert c2` leaves an unmerged index, then a refused `-n` run. */
  const refusedNoCommit = async (
    order: (ids: Record<'c1' | 'c2' | 'c4', ObjectId>) => ObjectId[],
  ) => {
    const { ctx, c1, c2 } = await seedLinear();
    await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
    await add(ctx, ['f.txt']);
    await commit(ctx, { message: 'c3 top', author: MAIN_AUTHOR });
    await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g\n');
    await add(ctx, ['g.txt']);
    const c4 = (await commit(ctx, { message: 'c4 add g', author: MAIN_AUTHOR })).id;
    await revertRun(ctx, { commits: [c2] });
    await leaveUnmergedIndex(ctx);
    await revertRun(ctx, { commits: order({ c1, c2, c4 }), noCommit: true }).catch(() => undefined);
    return { ctx, c1, c2, c4 };
  };

  const resolveToHead = async (ctx: Context): Promise<void> => {
    await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nB3\nc\n');
    await add(ctx, ['f.txt']);
  };

  describe.each([
    ['skip', (ctx: Context) => revertSkip(ctx)],
    [
      'continue',
      async (ctx: Context) => {
        await resolveToHead(ctx);
        return revertContinue(ctx);
      },
    ],
  ] as const)('Given the first revert is dropped by --%s and the second is clean', (_, resume) => {
    describe('When the sequence resumes', () => {
      it('Then it applies the second revert without committing and leaves its message, its marker and no sequencer', async () => {
        // Arrange
        const { ctx, c4 } = await refusedNoCommit(({ c2, c4 }) => [c2, c4]);
        const headBefore = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act
        const result = await resume(ctx);

        // Assert
        expect(result).toEqual({ kind: 'no-commit', sources: [c4] });
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(headBefore);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(true);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/REVERT_HEAD`)).toBe(`${c4}\n`);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`)).toBe(
          `Revert "c4 add g"\n\nThis reverts commit ${c4}.\n`,
        );
        expect(await ctx.fs.exists(work(ctx, 'g.txt'))).toBe(false);
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given the first revert is dropped by --skip and the second conflicts', () => {
    describe('When the sequence resumes', () => {
      it('Then it stops on the conflict, keeping the sequencer from that revert on, the no-commit opts, the marker and the conflicted message', async () => {
        // Arrange
        const { ctx } = await refusedNoCommit(({ c2, c4 }) => [c4, c2]);

        // Act
        const result = await revertSkip(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/todo`)).toMatch(
          /^revert [0-9a-f]{7} c2 mid\n$/,
        );
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/opts`)).toBe(
          '[options]\n\tno-commit = true\n',
        );
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(true);
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`)).toContain(
          '\n# Conflicts:\n#\tf.txt\n',
        );
      });
    });
  });

  describe('Given the sequence is stopped on its last revert after --skip', () => {
    describe('When the conflict is resolved and --continue runs', () => {
      it('Then it commits that revert, reports it as reverted and leaves no sequencer', async () => {
        // Arrange
        const { ctx, c1 } = await refusedNoCommit(({ c1, c2 }) => [c2, c1]);
        const stop = await revertSkip(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);
        const sut = revertContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(stop).toMatchObject({ kind: 'conflict', remaining: 0 });
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        expect(result).toEqual({ kind: 'reverted', commits: [{ source: c1, created: head }] });
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });
});

describe('revert — a commit.cleanup with no value', () => {
  const dropCleanupValue = async (ctx: Context): Promise<Record<string, unknown>> => {
    const config = `${gitDir(ctx)}/config`;
    await ctx.fs.append(config, encode('\n[commit]\n\tcleanup\n'));
    const line = (await ctx.fs.readUtf8(config)).split('\n').indexOf('\tcleanup') + 1;
    return { code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup', source: config, line };
  };

  describe('Given a clean revert to run', () => {
    describe('When it runs', () => {
      it('Then it refuses the key and changes nothing', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = revertRun;

        // Act
        const error = await dataOf(() => sut(ctx, { commits: [c2] }));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a resolved conflict', () => {
    describe('When --continue runs', () => {
      it('Then it refuses the key and keeps the stop', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = revertContinue;

        // Act
        const error = await dataOf(() => sut(ctx));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a stopped revert to drop', () => {
    describe('When --skip runs', () => {
      it('Then it refuses the key and keeps the stop', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = revertSkip;

        // Act
        const error = await dataOf(() => sut(ctx));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a stopped revert to leave', () => {
    describe('When --abort runs', () => {
      it('Then it refuses the key and keeps the stop', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = revertAbort;

        // Act
        const error = await dataOf(() => sut(ctx));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });
});

describe('revert — the cleanup mode of a sequence', () => {
  describe('Given commit.cleanup strip and a range that conflicts', () => {
    describe.each([
      { noCommit: false, lines: '' },
      { noCommit: true, lines: '\tno-commit = true\n' },
    ])('When it runs with noCommit $noCommit', ({ noCommit, lines }) => {
      it('Then sequencer/opts keeps the mode', async () => {
        // Arrange
        const { ctx, c2, c3 } = await seedRangeConflictStop();
        await revertAbort(ctx);
        await ctx.fs.append(`${gitDir(ctx)}/config`, encode('\n[commit]\n\tcleanup = strip\n'));
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: [c3, c2], noCommit });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/opts`)).toBe(
          `[options]\n${lines}\tdefault-msg-cleanup = strip\n`,
        );
      });
    });
  });

  const stoppedUnderBogus = async () => {
    const seed = await seedRangeConflictStop();
    await seed.ctx.fs.writeUtf8(
      `${gitDir(seed.ctx)}/sequencer/opts`,
      '[options]\n\tdefault-msg-cleanup = bogus\n',
    );
    return seed;
  };

  describe('Given opts holding an unknown mode and a resolved conflict', () => {
    describe('When --continue runs', () => {
      it('Then it refuses before committing the resolution', async () => {
        // Arrange
        const { ctx } = await stoppedUnderBogus();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const sut = revertContinue;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({
          code: 'CONFIG_INVALID_ENUM_VALUE',
          key: 'options.default-msg-cleanup',
          source: `${gitDir(ctx)}/sequencer/opts`,
          value: 'bogus',
          line: 2,
        });
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(head);
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(true);
        expect(await exists(ctx, 'MERGE_MSG')).toBe(true);
      });
    });
  });

  describe('Given opts holding an unknown mode and a stopped revert to drop', () => {
    describe('When --skip runs', () => {
      it('Then it refuses after dropping the stop', async () => {
        // Arrange
        const { ctx } = await stoppedUnderBogus();
        const sut = revertSkip;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', value: 'bogus' });
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(false);
      });
    });
  });

  describe('Given opts holding an unknown mode and a stopped revert to leave', () => {
    describe('When --abort runs', () => {
      it('Then it returns to the head of before the sequence', async () => {
        // Arrange
        const { ctx, preSeqHead } = await stoppedUnderBogus();
        const sut = revertAbort;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.head).toBe(preSeqHead);
        expect(await exists(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given a sequence stopped under strip and core.commentString T, then no mode', () => {
    describe('When --skip runs', () => {
      it('Then the next revert is cleaned by the stored mode', async () => {
        // Arrange
        const { ctx, c2, c3 } = await seedRangeConflictStop();
        await revertAbort(ctx);
        const configPath = `${gitDir(ctx)}/config`;
        await ctx.fs.append(configPath, encode('\n[core]\n\tcommentString = "T"\n'));
        const withoutMode = await ctx.fs.readUtf8(configPath);
        await ctx.fs.append(configPath, encode('[commit]\n\tcleanup = strip\n'));
        const stop = await revertRun(ctx, { commits: [c3, c2] });
        if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict');
        await ctx.fs.writeUtf8(configPath, withoutMode);
        invalidateConfigCache(ctx);
        const sut = revertSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('reverted');
        const head = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        expect(head.message).toBe('Revert "c2 edit g"\n');
      });
    });
  });

  describe('Given opts holding default by hand and a second conflict ahead', () => {
    describe('When --skip stops again', () => {
      it('Then sequencer/opts is byte for byte the same', async () => {
        // Arrange
        const { ctx, c2, c3 } = await seedRangeConflictStop();
        await revertAbort(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g5\n');
        await add(ctx, ['g.txt']);
        await commit(ctx, { message: 'c5 re-edit g', author: MAIN_AUTHOR });
        const stop = await revertRun(ctx, { commits: [c3, c2] });
        if (stop.kind !== 'conflict') throw new Error('seed: expected a conflict');
        const byHand = '[options]\n\tdefault-msg-cleanup = default\n';
        await ctx.fs.writeUtf8(`${gitDir(ctx)}/sequencer/opts`, byHand);
        const sut = revertSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toMatchObject({ kind: 'conflict', commit: c2 });
        expect(await ctx.fs.readUtf8(`${gitDir(ctx)}/sequencer/opts`)).toBe(byHand);
      });
    });
  });
});

describe('revert — the options file beside a lone stop', () => {
  describe('Given a stored mode git does not know', () => {
    describe.each([
      { verb: '--continue', sut: revertContinue, kept: true },
      { verb: '--skip', sut: revertSkip, kept: false },
    ])('When $verb runs on a resolved index', ({ sut, kept }) => {
      it('Then it refuses and leaves REVERT_HEAD as git does', async () => {
        // Arrange
        const { ctx } = await seedConflictStop();
        await ctx.fs.mkdir(`${gitDir(ctx)}/sequencer`);
        await ctx.fs.writeUtf8(
          `${gitDir(ctx)}/sequencer/opts`,
          '[options]\n\tdefault-msg-cleanup = bogus\n',
        );
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'a\nRESOLVED\nc\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', value: 'bogus' });
        expect(await exists(ctx, 'REVERT_HEAD')).toBe(kept);
      });
    });
  });
});

describe('revert — the message under commit.cleanup strip', () => {
  const STRIP = '\n[commit]\n\tcleanup = strip\n';

  describe('Given a core.commentString that opens a line of the message', () => {
    describe('When run', () => {
      it.each([
        ['R', (c2: ObjectId) => `This reverts commit ${c2}.\n`],
        ['T', () => 'Revert "c2 mid"\n'],
        [';', (c2: ObjectId) => `Revert "c2 mid"\n\nThis reverts commit ${c2}.\n`],
      ])('Then %s drops the lines it opens', async (comment, expected) => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.append(
          `${gitDir(ctx)}/config`,
          encode(`${STRIP}[core]\n\tcommentString = "${comment}"\n`),
        );
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: [c2] });

        // Assert
        if (result.kind !== 'reverted') throw new Error(`unexpected ${result.kind}`);
        const created = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        expect(created.message).toBe(expected(c2));
      });
    });
  });

  describe('Given a core.commentString that opens a line and no commit.cleanup', () => {
    describe('When run', () => {
      it('Then every line is kept', async () => {
        // Arrange
        const { ctx, c2 } = await seedLinear();
        await ctx.fs.append(`${gitDir(ctx)}/config`, encode('\n[core]\n\tcommentString = "R"\n'));
        const sut = revertRun;

        // Act
        const result = await sut(ctx, { commits: [c2] });

        // Assert
        if (result.kind !== 'reverted') throw new Error(`unexpected ${result.kind}`);
        const created = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        expect(created.message).toBe(`Revert "c2 mid"\n\nThis reverts commit ${c2}.\n`);
      });
    });
  });
});

describe('revert stop under commit.cleanup scissors', () => {
  const CUT_BLOCK = [
    '# ------------------------ >8 ------------------------',
    '# Do not modify or remove the line above.',
    '# Everything below it will be ignored.',
    '#',
    '',
  ].join('\n');

  const writeConfig = async (ctx: Context, text: string): Promise<void> => {
    await ctx.fs.writeUtf8(`${gitDir(ctx)}/config`, text);
    invalidateConfigCache(ctx);
  };

  /** `c3` clashes with a revert of `c2`, `c5` with a revert of `c4`. */
  const seedTwoClashes = async () => {
    const { ctx, c2 } = await seedLinear();
    const edit = async (name: string, content: string, message: string): Promise<ObjectId> => {
      await ctx.fs.writeUtf8(work(ctx, name), content);
      await add(ctx, [name]);
      return (await commit(ctx, { message, author: MAIN_AUTHOR })).id;
    };
    await edit('f.txt', 'a\nB3\nc\n', 'c3 top');
    const c4 = await edit('g.txt', 'g4\n', 'c4 add g');
    await edit('g.txt', 'g5\n', 'c5 edit g');
    const config = await ctx.fs.readUtf8(`${gitDir(ctx)}/config`);
    await writeConfig(ctx, `${config}\n[commit]\n\tcleanup = scissors\n`);
    return { ctx, c2, c4, config };
  };

  const blockOf = (subject: string, source: ObjectId, path: string): string =>
    `Revert "${subject}"\n\nThis reverts commit ${source}.\n\n${CUT_BLOCK}# Conflicts:\n#\t${path}\n`;

  describe('Given a revert that conflicts', () => {
    describe.each([false, true])('When run with no-commit %s', (noCommit) => {
      it('Then MERGE_MSG opens the conflict block with the cut line', async () => {
        // Arrange
        const { ctx, c2 } = await seedTwoClashes();
        const sut = revertRun;

        // Act
        await sut(ctx, { commits: [c2], noCommit });

        // Assert
        const result = await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`);
        expect(result).toBe(blockOf('c2 mid', c2, 'f.txt'));
      });
    });
  });

  describe('Given a sequence stopped under scissors, then commit.cleanup unset', () => {
    describe('When skipped to another conflict', () => {
      it('Then MERGE_MSG still opens the block with the cut line', async () => {
        // Arrange
        const { ctx, c2, c4, config } = await seedTwoClashes();
        await revertRun(ctx, { commits: [c2, c4] });
        await writeConfig(ctx, config);
        const sut = revertSkip;

        // Act
        await sut(ctx);

        // Assert
        const result = await ctx.fs.readUtf8(`${gitDir(ctx)}/MERGE_MSG`);
        expect(result).toBe(blockOf('c4 add g', c4, 'g.txt'));
      });
    });
  });
});
