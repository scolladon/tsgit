import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { rebaseRun } from '../../../../src/application/commands/rebase.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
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

const exists = (ctx: Context, relative: string): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/${relative}`);

/** main: base. other: ox adds x and w. withO: o1 adds y, o2 adds x (already on other), o3 adds z. HEAD on withO. */
const seedEmptyPick = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'a', '1\n2\n3\n', 'base');
  await branchCreate(ctx, { name: 'other' });
  await branchCreate(ctx, { name: 'withO' });
  await checkout(ctx, { rev: 'other' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/w`, 'w\n');
  const otherTip = await writeAddCommit(ctx, 'x', 'x\n', 'ox');
  await checkout(ctx, { rev: 'withO' });
  const o1 = await writeAddCommit(ctx, 'y', 'y\n', 'o1');
  const o2 = await writeAddCommit(ctx, 'x', 'x\n', 'o2');
  const o3 = await writeAddCommit(ctx, 'z', 'z\n', 'o3');
  return { ctx, o1, o2, o3, otherTip };
};

describe('rebaseRun -i over a pick that became empty', () => {
  describe('Given o2 whose change other already carries, When rebased with pick o1, o2, o3', () => {
    it('Then it returns the empty result naming o2 with one pick remaining', async () => {
      // Arrange
      const { ctx, o1, o2, o3 } = await seedEmptyPick();

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o2 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(sut).toEqual({ kind: 'empty', commit: o2, remaining: 1 });
    });

    it('Then HEAD is detached at the replay of o1 and the branch still names o3', async () => {
      // Arrange
      const { ctx, o1, o2, o3 } = await seedEmptyPick();

      // Act
      await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o2 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect((await reflogMessages(ctx, 'HEAD'))[0]).toBe('rebase (pick): o1');
      expect(await resolveRef(ctx, 'refs/heads/withO' as RefName)).toBe(o3);
    });

    it('Then the stop state names o2 and carries its message', async () => {
      // Arrange
      const { ctx, o1, o2, o3 } = await seedEmptyPick();

      // Act
      await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o2 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(await readGit(ctx, 'CHERRY_PICK_HEAD')).toBe(`${o2}\n`);
      expect(await readGit(ctx, 'REBASE_HEAD')).toBe(`${o2}\n`);
      expect(await readMerge(ctx, 'stopped-sha')).toBe(`${o2}\n`);
      expect(await readGit(ctx, 'MERGE_MSG')).toBe('o2\n');
      expect(await readMerge(ctx, 'message')).toBe('o2\n');
      expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${o3} # o3\n`);
      expect(await readMerge(ctx, 'done')).toMatch(new RegExp(`pick ${o2} # o2\\n$`));
      expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
      expect(await readMerge(ctx, 'end')).toBe('3\n');
      expect(await readMerge(ctx, 'rewritten-list')).toMatch(new RegExp(`^${o1} [0-9a-f]{40}\\n$`));
      expect(await exists(ctx, 'rebase-merge/amend')).toBe(false);
      expect(await exists(ctx, 'rebase-merge/drop_redundant_commits')).toBe(false);
    });
  });

  describe('Given o2 whose change other already carries, When o2 is reworded', () => {
    it('Then it stops empty and keeps the original message', async () => {
      // Arrange
      const { ctx, o1, o2 } = await seedEmptyPick();

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'reword', oid: o2, message: 'new o2' },
        ],
      });

      // Assert
      expect(sut).toEqual({ kind: 'empty', commit: o2, remaining: 0 });
      expect(await readMerge(ctx, 'message')).toBe('o2\n');
      expect(await readMerge(ctx, 'done')).toMatch(new RegExp(`reword ${o2} # o2\\n$`));
    });
  });

  describe('Given o2 whose change other already carries, When o2 is edited', () => {
    it('Then it stops empty rather than stopped and writes no amend', async () => {
      // Arrange
      const { ctx, o1, o2 } = await seedEmptyPick();

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'edit', oid: o2 },
        ],
      });

      // Assert
      expect(sut).toEqual({ kind: 'empty', commit: o2, remaining: 0 });
      expect(await exists(ctx, 'rebase-merge/amend')).toBe(false);
    });
  });

  describe('Given o2 first in the todo, When rebased', () => {
    it('Then HEAD is the upstream tip and nothing is recorded as rewritten', async () => {
      // Arrange
      const { ctx, o2, o3, otherTip } = await seedEmptyPick();

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o2 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(sut).toEqual({ kind: 'empty', commit: o2, remaining: 1 });
      expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(otherTip);
      expect(await exists(ctx, 'rebase-merge/rewritten-list')).toBe(false);
    });
  });

  describe('Given a tree-equal commit that is empty by origin, When rebased', () => {
    it('Then it is committed, not stopped on', async () => {
      // Arrange
      const { ctx, o1, o3 } = await seedEmptyPick();
      const oe = (await commit(ctx, { message: 'oe', author: AUTHOR, allowEmpty: true })).id;

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o3 },
          { action: 'pick', oid: oe },
        ],
      });

      // Assert
      expect(sut.kind).toBe('rebased');
    });
  });

  describe('Given a pick whose merge changes the tree, When rebased', () => {
    it('Then it is committed, not stopped on', async () => {
      // Arrange
      const { ctx, o1, o3 } = await seedEmptyPick();

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(sut.kind).toBe('rebased');
    });
  });

  describe('Given an originally empty commit sitting on HEAD, When rebased', () => {
    it('Then it is fast-forwarded and kept', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'a', '1\n', 'base');
      await branchCreate(ctx, { name: 'topic' });
      await checkout(ctx, { rev: 'topic' });
      const empty = (await commit(ctx, { message: 'oe', author: AUTHOR, allowEmpty: true })).id;

      // Act
      const sut = await rebaseRun(ctx, {
        upstream: 'main',
        interactive: [{ action: 'pick', oid: empty }],
      });

      // Assert
      expect(sut.kind).toBe('rebased');
      expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(empty);
    });
  });

  describe.each(['squash', 'fixup'] as const)(
    'Given o2 that became empty, When %s follows pick o1',
    (action) => {
      it('Then it melds without a stop', async () => {
        // Arrange
        const { ctx, o1, o2 } = await seedEmptyPick();

        // Act
        const sut = await rebaseRun(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action, oid: o2 },
          ],
        });

        // Assert
        expect(sut.kind).toBe('rebased');
      });
    },
  );
});
