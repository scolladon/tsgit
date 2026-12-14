import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { IndexEntry, IndexEntryFlags } from '../../../../src/domain/git-index/index.js';
import type { AuthorIdentity, FilePath } from '../../../../src/domain/objects/index.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const COMMITTED = 'committed\n';

const seedCommitted = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, COMMITTED);
  await add(ctx, ['a.txt']);
  await commit(ctx, { message: 'first', author });
  return ctx;
};

describe('checkout forcing the current branch', () => {
  describe('Given a tracked file edited in the work tree', () => {
    describe('When checkout forces the current branch', () => {
      it('Then the file is rewritten to the committed content', async () => {
        // Arrange
        const ctx = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'edited!!\n');

        // Act
        await checkout(ctx, { rev: 'main', force: true });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe(COMMITTED);
      });
    });
  });

  describe('Given stages 2-3 of a path absent from the target', () => {
    describe('When checkout forces the current branch', () => {
      it('Then the path leaves the work tree and the index', async () => {
        // Arrange
        const ctx = await seedCommitted();
        const index = await readIndex(ctx);
        const [staged] = index.entries;
        if (staged === undefined) throw new Error('nothing staged');
        const conflict = (stage: 2 | 3): IndexEntry => ({
          ...staged,
          path: 'n' as FilePath,
          flags: { ...staged.flags, stage },
        });
        const lock = await acquireIndexLock(ctx);
        await lock.commit([...index.entries, conflict(2), conflict(3)], 'replace');
        await lock.release();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/n`, 'conflicted\n');

        // Act
        await checkout(ctx, { rev: 'main', force: true });

        // Assert
        const after = await readIndex(ctx);
        expect(after.entries.map((e) => e.path)).toEqual(['a.txt']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/n`)).toBe(false);
      });
    });
  });

  describe('Given a tracked file edited in the work tree and agreed on by HEAD, index and target', () => {
    describe('When checkout switches to the current branch without force', () => {
      it('Then the edit is kept', async () => {
        // Arrange
        const ctx = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'edited!!\n');

        // Act
        await checkout(ctx, { rev: 'main' });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('edited!!\n');
      });
    });
  });
});

const OTHER_BRANCH = 'other';

const flag = async (
  ctx: Awaited<ReturnType<typeof seedCommitted>>,
  path: string,
  flags: Partial<IndexEntryFlags>,
): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    (await readIndex(ctx)).entries.map((e) =>
      e.path === path ? { ...e, flags: { ...e.flags, ...flags } } : e,
    ),
    'replace',
  );
};

/** main holds a.txt and b.txt; `other` rewrites both; the work tree is back on main with both edited. */
const seedTwoEditedFilesOverABranchChangingBoth = async () => {
  const ctx = await seedCommitted();
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, COMMITTED);
  await add(ctx, ['b.txt']);
  await commit(ctx, { message: 'second', author });
  await branchCreate(ctx, { name: OTHER_BRANCH });
  await checkout(ctx, { rev: OTHER_BRANCH });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'other a\n');
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'other b\n');
  await add(ctx, ['a.txt', 'b.txt']);
  await commit(ctx, { message: 'other', author });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'edited a\n');
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'edited b!\n');
  return ctx;
};

const refusalDataOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    return (err as TsgitError).data;
  }
  return undefined;
};

describe('checkout forcing a branch over files git does not see as changed', () => {
  describe('Given a.txt and b.txt skip-worktree and edited, and a branch changing both', () => {
    describe('When checkout forces that branch', () => {
      it('Then it refuses naming a.txt alone and HEAD stays on main', async () => {
        // Arrange
        const ctx = await seedTwoEditedFilesOverABranchChangingBoth();
        await flag(ctx, 'a.txt', { skipWorktree: true });
        await flag(ctx, 'b.txt', { skipWorktree: true });
        const sut = checkout;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { rev: OTHER_BRANCH, force: true }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe('ref: refs/heads/main\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('edited a\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/b.txt`)).toBe('edited b!\n');
      });
    });
  });

  describe('Given a.txt assume-unchanged and edited, and a branch changing it', () => {
    describe('When checkout forces that branch', () => {
      it('Then it refuses naming a.txt', async () => {
        // Arrange
        const ctx = await seedTwoEditedFilesOverABranchChangingBoth();
        await flag(ctx, 'a.txt', { assumeValid: true });
        const sut = checkout;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { rev: OTHER_BRANCH, force: true }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
      });
    });
  });

  describe('Given a.txt and b.txt edited and a branch changing both', () => {
    describe('When checkout switches to that branch without force', () => {
      it('Then it refuses listing both paths', async () => {
        // Arrange
        const ctx = await seedTwoEditedFilesOverABranchChangingBoth();
        const sut = checkout;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { rev: OTHER_BRANCH }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a.txt', 'b.txt'],
          untracked: [],
        });
      });
    });
  });
});
