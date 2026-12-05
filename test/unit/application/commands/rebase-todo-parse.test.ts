import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { type RebaseInstruction, rebaseRun } from '../../../../src/application/commands/rebase.js';
import { tagCreate } from '../../../../src/application/commands/tag.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { readCommitData } from '../../../../src/application/primitives/internal/read-commit-data.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'Feat',
  email: 'feat@y',
  timestamp: 100,
  timezoneOffset: '+0200',
};

const setUser = (ctx: Context): Promise<void> =>
  ctx.fs.appendUtf8(`${ctx.layout.gitDir}/config`, '\n[user]\n\tname = Ada\n\temail = rb@x\n');

const writeAddCommit = async (
  ctx: Context,
  name: string,
  body: string,
  message: string,
): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, body);
  await add(ctx, [name]);
  return (await commit(ctx, { message, author: AUTHOR })).id;
};

const readMerge = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/${name}`);

const readGit = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/${name}`);

const reflogMessages = async (ctx: Context, ref: string): Promise<ReadonlyArray<string>> =>
  (await readReflog(ctx, ref as RefName)).map((e) => e.message).reverse();

const headOf = async (ctx: Context): Promise<ObjectId> =>
  (await resolveRef(ctx, 'HEAD' as RefName)) as ObjectId;

const branchTip = async (ctx: Context, name: string): Promise<ObjectId> =>
  (await resolveRef(ctx, `refs/heads/${name}` as RefName)) as ObjectId;

const parentsOf = async (ctx: Context, id: ObjectId): Promise<ReadonlyArray<ObjectId>> =>
  (await readCommitData(ctx, id)).parents;

const messageOf = async (ctx: Context, id: ObjectId): Promise<string> =>
  (await readCommitData(ctx, id)).message;

/**
 * main: base, m1. topic (from base): t1, t2. side (from base): s1, then merge of s1 and q1.
 * other (from m1): o1. tag-side annotates s1. HEAD ends on topic.
 */
const seed = async () => {
  const hooks = new MemoryHookRunner();
  const ctx = createMemoryContext({ hooks });
  await init(ctx);
  await setUser(ctx);
  const base = await writeAddCommit(ctx, 'a', '1\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'topic' });
  const t1 = await writeAddCommit(ctx, 't1', 't1\n', 't1');
  const t2 = await writeAddCommit(ctx, 't2', 't2\n', 't2');
  await checkout(ctx, { rev: 'side' });
  const s1 = await writeAddCommit(ctx, 's', 's\n', 's1');
  await branchCreate(ctx, { name: 'side2' });
  await checkout(ctx, { rev: 'side2' });
  const q1 = await writeAddCommit(ctx, 'q', 'q\n', 'q1');
  const merge = await createCommit(ctx, {
    tree: (await readCommitData(ctx, q1)).tree,
    parents: [s1, q1],
    author: AUTHOR,
    committer: AUTHOR,
    message: 'merge side2\n',
    extraHeaders: [],
  });
  await updateRef(ctx, 'refs/heads/side' as RefName, merge, { reflogMessage: 'branch: seed' });
  await checkout(ctx, { rev: 'main' });
  const m1 = await writeAddCommit(ctx, 'm', 'm\n', 'm1');
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  const o1 = await writeAddCommit(ctx, 'o', 'o\n', 'o1');
  await tagCreate(ctx, { name: 'tag-side', target: s1, message: 'tag of s1' });
  await checkout(ctx, { rev: 'topic' });
  return { ctx, hooks, base, t1, t2, s1, q1, merge, m1, o1 };
};

const run = (ctx: Context, interactive: ReadonlyArray<RebaseInstruction>) =>
  rebaseRun(ctx, { upstream: 'main', interactive });

describe('rebaseRun with todo lines outside the rebased range', () => {
  describe('Given topic t1, t2 and side s1 outside main..topic', () => {
    describe('When run with pick t1, pick s1, pick t2', () => {
      it('Then s1 replays between them', async () => {
        // Arrange
        const { ctx, t1, s1, t2, m1 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: s1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        if (result.kind !== 'rebased') throw new Error(`unexpected ${result.kind}`);
        expect(result.commits.map((c) => c.source)).toEqual([t1, s1, t2]);
        const created = result.commits.map((c) => c.created);
        expect(await parentsOf(ctx, created[0] as ObjectId)).toEqual([m1]);
        expect(await parentsOf(ctx, created[1] as ObjectId)).toEqual([created[0]]);
        expect(await parentsOf(ctx, created[2] as ObjectId)).toEqual([created[1]]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/s`)).toBe(true);
        expect(await reflogMessages(ctx, 'HEAD')).toContain(`rebase (pick): s1`);
      });
    });

    describe('When run with pick t1, pick side~1, pick t2', () => {
      it('Then side~1 replays as s1', async () => {
        // Arrange
        const { ctx, t1, s1, t2 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: 'side~1' },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        if (result.kind !== 'rebased') throw new Error(`unexpected ${result.kind}`);
        expect(result.commits.map((c) => c.source)).toEqual([t1, s1, t2]);
      });
    });

    describe('When run with reword s1', () => {
      it('Then s1 replays with the new message and post-rewrite amend fires', async () => {
        // Arrange
        const { ctx, hooks, t1, s1, t2 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'reword', oid: s1, message: 'RW-s1' },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await branchTip(ctx, 'topic');
        const [tip1] = await parentsOf(ctx, tip);
        expect(await messageOf(ctx, tip1 as ObjectId)).toBe('RW-s1\n');
        expect(hooks.calls.some((c) => c.name === 'post-rewrite' && c.args[0] === 'amend')).toBe(
          true,
        );
      });
    });

    describe('When run with edit s1', () => {
      it('Then it stops on s1 with the state git leaves', async () => {
        // Arrange
        const { ctx, t1, s1, t2 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'edit', oid: s1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(result).toEqual({ kind: 'stopped', commit: s1, remaining: 1 });
        expect(await readMerge(ctx, 'done')).toBe(`pick ${t1} # t1\nedit ${s1} # s1\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${t2} # t2\n`);
        expect(await readMerge(ctx, 'stopped-sha')).toBe(`${s1}\n`);
        expect(await readGit(ctx, 'REBASE_HEAD')).toBe(`${s1}\n`);
        expect(await readMerge(ctx, 'amend')).toBe(`${await headOf(ctx)}\n`);
      });
    });

    describe('When run with pick t1, squash s1, pick t2', () => {
      it('Then t1 and s1 meld into one commit on m1', async () => {
        // Arrange
        const { ctx, t1, s1, t2, m1 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'squash', oid: s1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(result.kind).toBe('rebased');
        const [melded] = await parentsOf(ctx, await branchTip(ctx, 'topic'));
        expect(await parentsOf(ctx, melded as ObjectId)).toEqual([m1]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/s`)).toBe(true);
      });
    });

    describe('When run with pick t1, fixup s1, pick t2', () => {
      it('Then the meld keeps the message of t1', async () => {
        // Arrange
        const { ctx, t1, s1, t2 } = await seed();
        const sut = run;

        // Act
        await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'fixup', oid: s1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        const [melded] = await parentsOf(ctx, await branchTip(ctx, 'topic'));
        expect(await messageOf(ctx, melded as ObjectId)).toBe('t1\n');
      });
    });

    describe('When run with a leading pick s1', () => {
      it('Then s1 replays on m1', async () => {
        // Arrange
        const { ctx, t1, s1, t2, m1 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: s1 },
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        if (result.kind !== 'rebased') throw new Error(`unexpected ${result.kind}`);
        expect(await parentsOf(ctx, (result.commits[0] as { created: ObjectId }).created)).toEqual([
          m1,
        ]);
      });
    });

    describe('When run with drop s1', () => {
      it('Then only t1 and t2 are replayed', async () => {
        // Arrange
        const { ctx, t1, s1, t2 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'drop', oid: s1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        if (result.kind !== 'rebased') throw new Error(`unexpected ${result.kind}`);
        expect(result.commits.map((c) => c.source)).toEqual([t1, t2]);
      });
    });

    describe('When run with pick tag-side', () => {
      it('Then the peeled commit s1 is the recorded source', async () => {
        // Arrange
        const { ctx, t1, s1, t2 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: 'tag-side' },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        if (result.kind !== 'rebased') throw new Error(`unexpected ${result.kind}`);
        expect(result.commits.map((c) => c.source)).toEqual([t1, s1, t2]);
      });
    });

    describe('When run with pick base mid-list', () => {
      it('Then it stops on the empty pick', async () => {
        // Arrange
        const { ctx, t1, t2, base } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: base },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(result).toEqual({ kind: 'empty', commit: base, remaining: 1 });
      });
    });

    describe('When run with pick m1 mid-list', () => {
      it('Then it stops on the empty pick', async () => {
        // Arrange
        const { ctx, t1, t2, m1 } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: m1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(result).toEqual({ kind: 'empty', commit: m1, remaining: 1 });
      });
    });

    describe('When run with pick o1 first', () => {
      it('Then o1 folds into the start entry and post-rewrite lists t1 and t2 only', async () => {
        // Arrange
        const { ctx, hooks, t1, t2, o1 } = await seed();
        const sut = run;

        // Act
        await sut(ctx, [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        const log = await reflogMessages(ctx, 'HEAD');
        expect(log.find((m) => m.startsWith('rebase (start)'))).toBe(
          'rebase (start): checkout main',
        );
        const start = (await readReflog(ctx, 'HEAD' as RefName)).find((e) =>
          e.message.startsWith('rebase (start)'),
        );
        expect(start?.newId).toBe(o1);
        const rewrite = hooks.calls.find(
          (c) => c.name === 'post-rewrite' && c.args[0] === 'rebase',
        );
        expect(rewrite?.stdin.split('\n').map((row) => row.split(' ')[0])).toEqual([t1, t2, '']);
      });
    });

    describe('When run with drop merge', () => {
      it('Then it finishes', async () => {
        // Arrange
        const { ctx, t1, t2, merge } = await seed();
        const sut = run;

        // Act
        const result = await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'drop', oid: merge },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });
});
