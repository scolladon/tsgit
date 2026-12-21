import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../../src/application/commands/branch.js';
import { checkout } from '../../../../../src/application/commands/checkout.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import { octopusMerge } from '../../../../../src/application/commands/internal/octopus-merge.js';
import {
  outcomesBetween,
  workTreeTakes,
  writeOctopusConflict,
  writeOctopusTree,
} from '../../../../../src/application/commands/internal/octopus-worktree.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import { flattenEscapedTree } from '../../../../../src/application/primitives/flatten-tree.js';
import { acquireIndexLock } from '../../../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../../src/application/primitives/read-object.js';
import { resolveRef } from '../../../../../src/application/primitives/resolve-ref.js';
import { updateCoreConfig } from '../../../../../src/application/primitives/update-config.js';
import {
  FILE_MODE,
  type FilePath,
  type ObjectId,
  type RefName,
} from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

const AUTHOR = { name: 'Ada', email: 'a@x', timestamp: 100, timezoneOffset: '+0000' };

const write = (ctx: Context, name: string, body: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, body);

const readWork = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.workDir}/${name}`);

const commitFile = async (ctx: Context, name: string, body: string): Promise<void> => {
  await write(ctx, name, body);
  await add(ctx, [name]);
  await commit(ctx, { message: `${name} ${body.trim()}`, author: AUTHOR });
};

const branchFromMain = async (ctx: Context, name: string): Promise<void> => {
  await checkout(ctx, { rev: 'main' });
  await branchCreate(ctx, { name });
  await checkout(ctx, { rev: name });
};

const tipOf = (ctx: Context, name: string): Promise<ObjectId> =>
  resolveRef(ctx, `refs/heads/${name}` as RefName) as Promise<ObjectId>;

const treeOfCommit = async (ctx: Context, id: ObjectId): Promise<ObjectId> => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('expected a commit');
  return obj.data.tree;
};

interface Repo {
  readonly ctx: Context;
  readonly head: ObjectId;
  readonly r1: ObjectId;
  readonly r2: ObjectId;
}

/** `main` adds `x` as `ours`; `r1` adds `r1`; `r2` adds `x` as `theirs`; HEAD is `main`. */
const diverged = async (): Promise<Repo> => {
  const ctx = createMemoryContext();
  await init(ctx, { initialBranch: 'main' });
  await commitFile(ctx, 'a', 'a\n');
  await branchFromMain(ctx, 'r1');
  await commitFile(ctx, 'r1', 'r1\n');
  await branchFromMain(ctx, 'r2');
  await commitFile(ctx, 'x', 'theirs\n');
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, 'x', 'ours\n');
  return {
    ctx,
    head: await tipOf(ctx, 'main'),
    r1: await tipOf(ctx, 'r1'),
    r2: await tipOf(ctx, 'r2'),
  };
};

const flatOf = async (ctx: Context, commitId: ObjectId) =>
  (await flattenEscapedTree(ctx, await treeOfCommit(ctx, commitId))).entries;

/** Sets skip-worktree on `path`, kept though the file is present. */
const hideFromWorkTree = async (ctx: Context, path: string): Promise<void> => {
  const { entries } = await readIndex(ctx);
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    entries.map((e) => (e.path === path ? { ...e, flags: { ...e.flags, skipWorktree: true } } : e)),
    'replace',
  );
  const config = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/config`,
    `${config}[sparse]\n\texpectFilesOutsideOfPatterns = true\n`,
  );
  invalidateConfigCache(ctx);
};

const entry = (id: string) => ({ id: id as ObjectId, mode: FILE_MODE.REGULAR });

describe('octopus-worktree', () => {
  describe('Given a target that drops one path and keeps another', () => {
    describe('When the moves from ours to the target are listed', () => {
      it('Then each target path is resolved and each dropped path is deleted', () => {
        // Arrange
        const ours = new Map<FilePath, ReturnType<typeof entry>>([
          ['kept' as FilePath, entry('1')],
          ['gone' as FilePath, entry('2')],
        ]);
        const target = new Map<FilePath, ReturnType<typeof entry>>([
          ['kept' as FilePath, entry('3')],
          ['new' as FilePath, entry('4')],
        ]);
        const sut = outcomesBetween;

        // Act
        const result = sut(ours, target, new Set());

        // Assert
        expect(result).toEqual([
          { status: 'resolved-known', path: 'kept', id: '3', mode: FILE_MODE.REGULAR },
          { status: 'resolved-known', path: 'new', id: '4', mode: FILE_MODE.REGULAR },
          { status: 'resolved-deleted', path: 'gone' },
        ]);
      });
    });
  });

  describe('Given a dropped path that is spared', () => {
    describe('When the moves are listed', () => {
      it('Then the spared path is not deleted', () => {
        // Arrange
        const ours = new Map<FilePath, ReturnType<typeof entry>>([
          ['gone' as FilePath, entry('2')],
        ]);
        const sut = outcomesBetween;

        // Act
        const result = sut(ours, new Map(), new Set(['gone' as FilePath]));

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a merged tree adding a path and a clean work tree', () => {
    describe('When asked whether the work tree takes it', () => {
      it('Then it does', async () => {
        // Arrange
        const { ctx, head, r1 } = await diverged();
        const sut = workTreeTakes;

        // Act
        const result = await sut(ctx, await flatOf(ctx, head), await flatOf(ctx, r1));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given an untracked file at a path the merged tree adds', () => {
    describe('When asked whether the work tree takes it', () => {
      it('Then it does not', async () => {
        // Arrange
        const { ctx, head, r1 } = await diverged();
        await write(ctx, 'r1', 'untracked\n');
        const sut = workTreeTakes;

        // Act
        const result = await sut(ctx, await flatOf(ctx, head), await flatOf(ctx, r1));

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a clean merge target over HEAD', () => {
    describe('When the tree is written', () => {
      it('Then the work tree and the index take the target and the lock is released', async () => {
        // Arrange
        const { ctx, head, r1 } = await diverged();
        const sut = writeOctopusTree;

        // Act
        const result = await sut(ctx, {
          target: await treeOfCommit(ctx, r1),
          head: await treeOfCommit(ctx, head),
        });

        // Assert
        expect(result).toBeUndefined();
        expect(await readWork(ctx, 'r1')).toBe('r1\n');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toContain('r1');
        expect(
          await sut(ctx, {
            target: await treeOfCommit(ctx, r1),
            head: await treeOfCommit(ctx, r1),
          }),
        ).toBeUndefined();
      });
    });
  });

  describe('Given a local change to a tracked file the target rewrites', () => {
    describe('When the tree is written', () => {
      it('Then the refusal lists the file and the work tree keeps the change', async () => {
        // Arrange
        const { ctx, head, r2 } = await diverged();
        await write(ctx, 'x', 'LOCAL\n');
        const sut = writeOctopusTree;

        // Act
        const result = await sut(ctx, {
          target: await treeOfCommit(ctx, r2),
          head: await treeOfCommit(ctx, head),
        });

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: ['x'], untracked: [] });
        expect(await readWork(ctx, 'x')).toBe('LOCAL\n');
      });
    });
  });

  describe('Given a hidden file outside the sparse patterns that the target deletes', () => {
    describe('When the tree is written', () => {
      it('Then the file stays and leaves the index', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx, { initialBranch: 'main' });
        await commitFile(ctx, 'a', 'a\n');
        const target = await treeOfCommit(ctx, await tipOf(ctx, 'main'));
        await commitFile(ctx, 'docs/b', 'b\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n');
        await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'true' });
        const head = await treeOfCommit(ctx, await tipOf(ctx, 'main'));
        await hideFromWorkTree(ctx, 'docs/b');
        const sut = writeOctopusTree;

        // Act
        const result = await sut(ctx, { target, head });

        // Assert
        expect(result).toBeUndefined();
        expect(await readWork(ctx, 'docs/b')).toBe('b\n');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['a']);
      });
    });
  });

  describe('Given a refused tree write', () => {
    describe('When the index lock is acquired afterwards', () => {
      it('Then the acquisition succeeds because no index.lock was left behind', async () => {
        // Arrange
        const { ctx, head, r2 } = await diverged();
        await write(ctx, 'x', 'LOCAL\n');
        await writeOctopusTree(ctx, {
          target: await treeOfCommit(ctx, r2),
          head: await treeOfCommit(ctx, head),
        });
        const sut = acquireIndexLock;

        // Act
        const lock = await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(true);
        await lock.release();
      });
    });
  });

  describe('Given an octopus whose last head conflicts on a path', () => {
    describe('When the conflict is written', () => {
      it('Then writeStop receives the recorded paths and the work file holds the markers', async () => {
        // Arrange
        const { ctx, head, r1, r2 } = await diverged();
        const result = await octopusMerge(ctx, head, [
          { id: r1, name: 'r1' },
          { id: r2, name: 'r2' },
        ]);
        if (result.kind !== 'conflict') throw new Error('expected a conflict');
        const stops: ReadonlyArray<FilePath>[] = [];
        const sut = writeOctopusConflict;

        // Act
        const refusal = await sut(ctx, { ours: await flatOf(ctx, head), result }, async (paths) => {
          stops.push(paths);
        });

        // Assert
        expect(refusal).toBeUndefined();
        expect(stops).toEqual([['x']]);
        const conflict = result.conflicts.find((c) => c.path === 'x');
        expect(conflict?.conflictContent).toBeDefined();
        expect(await readWork(ctx, 'x')).toBe(new TextDecoder().decode(conflict?.conflictContent));
        expect(await readWork(ctx, 'r1')).toBe('r1\n');
      });
    });
  });

  describe('Given an octopus conflict whose stop state cannot be written', () => {
    describe('When the conflict is written', () => {
      it('Then the conflicted index is already on disk as the error comes back', async () => {
        // Arrange
        const { ctx, head, r1, r2 } = await diverged();
        const result = await octopusMerge(ctx, head, [
          { id: r1, name: 'r1' },
          { id: r2, name: 'r2' },
        ]);
        if (result.kind !== 'conflict') throw new Error('expected a conflict');
        const sut = writeOctopusConflict;

        // Act
        const attempt = sut(ctx, { ours: await flatOf(ctx, head), result }, () =>
          Promise.reject(new Error('no stop state')),
        );

        // Assert
        await expect(attempt).rejects.toThrow('no stop state');
        const { entries } = await readIndex(ctx);
        expect(entries.map(({ path, flags }) => [path, flags.stage])).toEqual([
          ['a', 0],
          ['r1', 0],
          ['x', 2],
          ['x', 3],
        ]);
      });
    });
  });

  describe('Given an untracked file where the octopus conflict writes', () => {
    describe('When the conflict is written', () => {
      it('Then the refusal comes back before writeStop runs or any file is written', async () => {
        // Arrange
        const { ctx, head, r1, r2 } = await diverged();
        const result = await octopusMerge(ctx, head, [
          { id: r1, name: 'r1' },
          { id: r2, name: 'r2' },
        ]);
        if (result.kind !== 'conflict') throw new Error('expected a conflict');
        await write(ctx, 'r1', 'untracked\n');
        const stops: ReadonlyArray<FilePath>[] = [];
        const sut = writeOctopusConflict;

        // Act
        const refusal = await sut(ctx, { ours: await flatOf(ctx, head), result }, async (paths) => {
          stops.push(paths);
        });

        // Assert
        expect(refusal).toEqual({ kind: 'refused', localChanges: [], untracked: ['r1'] });
        expect(stops).toEqual([]);
        expect(await readWork(ctx, 'x')).toBe('ours\n');
        expect(await readWork(ctx, 'r1')).toBe('untracked\n');
      });
    });
  });
});
