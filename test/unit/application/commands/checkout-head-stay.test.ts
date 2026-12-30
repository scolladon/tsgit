import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { readHeadRaw } from '../../../../src/application/primitives/internal/repo-state.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const HEAD = 'HEAD' as RefName;

const seedMain = async (): Promise<{ ctx: Context; runner: MemoryHookRunner; tip: ObjectId }> => {
  const runner = new MemoryHookRunner();
  const ctx = createMemoryContext({ hooks: runner });
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const tip = (await commit(ctx, { message: 'first', author })).id;
  return { ctx, runner, tip };
};

const reflogMessages = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await readReflog(ctx, HEAD)).map((entry) => entry.message);

describe('checkout of a bare HEAD spelling', () => {
  describe.each(['HEAD', '@'])('Given HEAD on main, When checkout rev %s', (rev) => {
    it('Then HEAD stays on main and no reflog entry is added', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      const before = await reflogMessages(ctx);

      // Act
      const result = await checkout(ctx, { rev });

      // Assert
      expect(result).toEqual({
        branch: 'refs/heads/main',
        id: tip,
        detached: false,
        changedPaths: 0,
      });
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      expect(await reflogMessages(ctx)).toEqual(before);
    });
  });

  describe('Given HEAD on main, When checkout with no rev', () => {
    it('Then HEAD stays on main and no reflog entry is added', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      const before = await reflogMessages(ctx);

      // Act
      const sut = checkout;
      const result = await sut(ctx, {});

      // Assert
      expect(result).toEqual({
        branch: 'refs/heads/main',
        id: tip,
        detached: false,
        changedPaths: 0,
      });
      expect(await reflogMessages(ctx)).toEqual(before);
    });
  });

  describe('Given HEAD on main, When checkout with detach and no rev', () => {
    it('Then HEAD detaches at main and the reflog logs the move from main to HEAD', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();

      // Act
      const sut = checkout;
      const result = await sut(ctx, { detach: true });

      // Assert
      expect(result.detached).toBe(true);
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
      expect((await reflogMessages(ctx)).at(-1)).toBe('checkout: moving from main to HEAD');
    });
  });

  describe('Given a detached HEAD, When checkout rev HEAD', () => {
    it('Then no reflog entry is added and the result reports branch undefined, detached true', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      await checkout(ctx, { rev: tip, detach: true });
      const before = await reflogMessages(ctx);

      // Act
      const result = await checkout(ctx, { rev: 'HEAD' });

      // Assert
      expect(result).toEqual({ branch: undefined, id: tip, detached: true, changedPaths: 0 });
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
      expect(await reflogMessages(ctx)).toEqual(before);
    });
  });

  describe('Given HEAD on main, When checkout rev HEAD with detach true', () => {
    it('Then HEAD detaches and the reflog logs the move from main to HEAD', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();

      // Act
      const result = await checkout(ctx, { rev: 'HEAD', detach: true });

      // Assert
      expect(result.detached).toBe(true);
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
      expect((await reflogMessages(ctx)).at(-1)).toBe('checkout: moving from main to HEAD');
    });
  });

  describe('Given HEAD on main, When checkout rev HEAD with createBranch nb', () => {
    it('Then nb is attached and the reflog logs the move from main to nb', async () => {
      // Arrange
      const { ctx } = await seedMain();

      // Act
      const result = await checkout(ctx, { rev: 'HEAD', createBranch: { name: 'nb' } });

      // Assert
      expect(result.branch).toBe('refs/heads/nb');
      expect((await reflogMessages(ctx)).at(-1)).toBe('checkout: moving from main to nb');
    });
  });

  describe.each(['HEAD', '@'])('Given a branch named HEAD, When checkout rev %s', (rev) => {
    it('Then HEAD attaches that branch and the reflog logs the move from main to HEAD', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/HEAD`, `${tip}\n`);

      // Act
      const result = await checkout(ctx, { rev });

      // Assert
      expect(result.branch).toBe('refs/heads/HEAD');
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'symbolic', target: 'refs/heads/HEAD' });
      expect((await reflogMessages(ctx)).at(-1)).toBe('checkout: moving from main to HEAD');
    });
  });

  describe('Given HEAD on main, When checkout rev HEAD~0', () => {
    it('Then HEAD detaches', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();

      // Act
      const result = await checkout(ctx, { rev: 'HEAD~0' });

      // Assert
      expect(result.detached).toBe(true);
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
    });
  });

  describe('Given HEAD on main and a post-checkout hook, When checkout rev HEAD', () => {
    it('Then post-checkout fires once with the same oid twice and the branch flag', async () => {
      // Arrange
      const { ctx, runner, tip } = await seedMain();
      const before = runner.calls.length;

      // Act
      await checkout(ctx, { rev: 'HEAD' });

      // Assert
      const post = runner.calls.slice(before).filter((call) => call.name === 'post-checkout');
      expect(post.map((call) => call.args)).toEqual([[tip, tip, '1']]);
    });
  });

  describe('Given HEAD on main and a MERGE_HEAD, When checkout rev HEAD', () => {
    it('Then MERGE_HEAD is removed', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${tip}\n`);

      // Act
      await checkout(ctx, { rev: 'HEAD' });

      // Assert
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
    });
  });

  describe.each([
    { form: 'the object id', flags: {} },
    { form: 'the object id with detach', flags: { detach: true } },
    { form: 'the object id with force', flags: { force: true } },
  ])('Given a detached HEAD, When checkout names the commit it is on by $form', ({ flags }) => {
    it('Then no reflog entry is added and HEAD is unchanged', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      await checkout(ctx, { rev: tip, detach: true });
      const before = await reflogMessages(ctx);

      // Act
      const sut = checkout;
      const result = await sut(ctx, { rev: tip, ...flags });

      // Assert
      expect(result).toEqual({ branch: undefined, id: tip, detached: true, changedPaths: 0 });
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
      expect(await reflogMessages(ctx)).toEqual(before);
    });
  });

  describe('Given HEAD on main, When checkout names the id of its tip', () => {
    it('Then HEAD detaches and one reflog entry is added', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      const before = await reflogMessages(ctx);

      // Act
      const sut = checkout;
      await sut(ctx, { rev: tip });

      // Assert
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
      expect(await reflogMessages(ctx)).toEqual([
        ...before,
        `checkout: moving from main to ${tip}`,
      ]);
    });
  });

  describe('Given a detached HEAD, When checkout names a branch at the same commit', () => {
    it('Then HEAD attaches and one reflog entry is added', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      await checkout(ctx, { rev: tip, detach: true });
      const before = await reflogMessages(ctx);

      // Act
      const sut = checkout;
      await sut(ctx, { rev: 'main' });

      // Assert
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      expect(await reflogMessages(ctx)).toEqual([
        ...before,
        `checkout: moving from ${tip} to main`,
      ]);
    });
  });

  describe('Given a detached HEAD, When checkout names another commit', () => {
    it('Then HEAD moves and one reflog entry is added', async () => {
      // Arrange
      const { ctx, tip } = await seedMain();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'b');
      await add(ctx, ['a.txt']);
      const second = (await commit(ctx, { message: 'second', author })).id;
      await checkout(ctx, { rev: second, detach: true });
      const before = await reflogMessages(ctx);

      // Act
      const sut = checkout;
      await sut(ctx, { rev: tip });

      // Assert
      expect(await readHeadRaw(ctx)).toEqual({ kind: 'direct', id: tip });
      expect(await reflogMessages(ctx)).toEqual([
        ...before,
        `checkout: moving from ${second} to ${tip}`,
      ]);
    });
  });

  describe('Given a detached HEAD and a post-checkout hook, When checkout names its commit', () => {
    it('Then post-checkout fires once with the same oid twice and the branch flag', async () => {
      // Arrange
      const { ctx, runner, tip } = await seedMain();
      await checkout(ctx, { rev: tip, detach: true });
      const before = runner.calls.length;

      // Act
      const sut = checkout;
      const result = await sut(ctx, { rev: tip });

      // Assert
      const post = runner.calls.slice(before).filter((call) => call.name === 'post-checkout');
      expect(post.map((call) => call.args)).toEqual([[tip, tip, '1']]);
      expect(result.detached).toBe(true);
      expect(result.id).toBe(tip);
    });
  });
});
