import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../../src/application/commands/add.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  worktreeBisecting,
  worktreeHolding,
} from '../../../../../src/application/commands/internal/checked-out-branches.js';
import { updateRef } from '../../../../../src/application/primitives/update-ref.js';
import { writeSymbolicRef } from '../../../../../src/application/primitives/write-symbolic-ref.js';
import { permissionDenied, type TsgitError } from '../../../../../src/domain/error.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

const SIDECAR = 'refs/heads/sidecar' as RefName;

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const sut = worktreeHolding;

/** A repository holding one commit, with `sidecar` pointing at it. */
const seedRepo = async (): Promise<{ ctx: Context; head: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const head = (await commit(ctx, { message: 'first', author: AUTHOR })).id;
  await updateRef(ctx, SIDECAR, head, { reflogMessage: 'seed' });
  return { ctx, head };
};

/** A repository whose single (main) worktree has a detached HEAD, so nothing
 *  but the state files below can make it hold a branch. */
const seedDetachedRepo = async (): Promise<Context> => {
  const { ctx, head } = await seedRepo();
  await updateRef(ctx, 'HEAD' as RefName, head, { reflogMessage: 'detach', noDeref: true });
  return ctx;
};

const writeState = (ctx: Context, relative: string, body: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${relative}`, body);

describe('worktreeHolding', () => {
  describe('Given a detached worktree with no rebase or bisect state', () => {
    describe('When the branch is looked up', () => {
      it('Then no worktree holds it', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a detached worktree mid-rebase under the merge backend', () => {
    describe('When the branch its head-name records is looked up', () => {
      it('Then that worktree holds it', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'rebase-merge/head-name', `${SIDECAR}\n`);

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given a detached worktree mid-rebase under the apply backend', () => {
    describe('When the branch its head-name records is looked up', () => {
      it('Then that worktree holds it, and rebase-merge is never consulted', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'rebase-apply/head-name', `${SIDECAR}\n`);
        await writeState(ctx, 'rebase-merge/head-name', 'refs/heads/other\n');

        // Act
        const held = await sut(ctx, SIDECAR);
        const shadowed = await sut(ctx, 'refs/heads/other' as RefName);

        // Assert
        expect(held).toBe(ctx.layout.workDir);
        expect(shadowed).toBeUndefined();
      });
    });
  });

  describe('Given an am in progress under the same rebase-apply directory', () => {
    describe('When a branch is looked up', () => {
      it('Then it holds nothing — an am records no branch of its own', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'rebase-apply/applying', '');
        await writeState(ctx, 'rebase-apply/head-name', `${SIDECAR}\n`);

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a rebase started from a detached HEAD', () => {
    describe.each([
      {
        body: 'detached HEAD\n',
        label: "git's detached-HEAD literal",
        composed: 'refs/heads/detached HEAD',
      },
      { body: '\n', label: 'an empty head-name', composed: 'refs/heads/' },
    ])('When head-name holds $label', (row) => {
      it('Then it names no branch at all, not even the one that text would compose', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'rebase-merge/head-name', row.body);

        // Act
        const held = await sut(ctx, SIDECAR);
        const composed = await sut(ctx, row.composed as RefName);

        // Assert
        expect(held).toBeUndefined();
        expect(composed).toBeUndefined();
      });
    });
  });

  describe('Given a head-name recording a short branch name without its prefix', () => {
    describe('When the full branch name is looked up', () => {
      it('Then the prefix is composed back on and the worktree holds it', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'rebase-merge/head-name', 'sidecar\n');

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given a bisect in progress', () => {
    describe('When the branch BISECT_START records is looked up', () => {
      it('Then that worktree holds it', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'BISECT_LOG', 'git bisect start\n');
        await writeState(ctx, 'BISECT_START', 'sidecar\n');

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given a BISECT_START left behind with no BISECT_LOG beside it', () => {
    describe('When the branch it names is looked up', () => {
      it('Then it holds nothing — the log is the gate', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'BISECT_START', 'sidecar\n');

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a bare main checkout carrying rebase state', () => {
    describe('When the branch that state names is looked up', () => {
      it('Then it holds nothing — a bare checkout is skipped outright', async () => {
        // Arrange
        const { ctx: base } = await seedRepo();
        const ctx: Context = { ...base, layout: { ...base.layout, bare: true } };
        await writeState(ctx, 'rebase-merge/head-name', `${SIDECAR}\n`);

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a worktree whose HEAD names the branch directly', () => {
    describe('When the branch is looked up', () => {
      it('Then that worktree holds it without any state file', async () => {
        // Arrange
        const { ctx } = await seedRepo();
        await writeSymbolicRef(ctx, 'HEAD' as RefName, SIDECAR);

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given a state file naming a branch with a byte outside UTF-8', () => {
    describe('When that branch is looked up', () => {
      it.each([
        { file: 'rebase-merge/head-name', body: 'refs/heads/caf\xe9\n', gate: undefined },
        { file: 'BISECT_START', body: 'caf\xe9\n', gate: 'BISECT_LOG' },
      ])('Then the worktree holds it, read from $file', async ({ file, body, gate }) => {
        // Arrange
        const ctx = await seedDetachedRepo();
        if (gate !== undefined) await writeState(ctx, gate, 'git bisect start\n');
        await ctx.fs.write(`${ctx.layout.gitDir}/${file}`, Buffer.from(body, 'latin1'));

        // Act
        const result = await sut(ctx, 'refs/heads/caf\uDCE9' as RefName);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given a state file that cannot be read for a reason other than absence', () => {
    describe('When the branch it would name is looked up', () => {
      it('Then that refusal propagates instead of reading as no state at all', async () => {
        // Arrange
        const base = await seedDetachedRepo();
        const target = `${base.layout.gitDir}/rebase-merge/head-name`;
        await writeState(base, 'rebase-merge/head-name', `${SIDECAR}\n`);
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            readUtf8: async (path: string) => {
              if (path === target) throw permissionDenied(path);
              return base.fs.readUtf8(path);
            },
          },
        };

        // Act
        const refusal = await sut(ctx, SIDECAR).catch((err: TsgitError) => err.data);

        // Assert
        expect(refusal).toEqual({ code: 'PERMISSION_DENIED', path: target });
      });
    });
  });

  describe('Given a linked worktree beside a main checkout carrying the rebase state', () => {
    describe('When the branch that state names is looked up', () => {
      it('Then only the main checkout holds it — each worktree reads its own admin dir', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        const adminDir = `${ctx.layout.gitDir}/worktrees/wt`;
        await ctx.fs.writeUtf8(`${adminDir}/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.writeUtf8(`${adminDir}/gitdir`, `${ctx.layout.workDir}/wt/.git\n`);
        await writeState(ctx, 'rebase-merge/head-name', `${SIDECAR}\n`);

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
      });
    });
  });
});

/** Registers a linked worktree `id` whose HEAD names main, bisecting `branch`
 *  when one is given. */
const addLinkedWorktree = async (ctx: Context, id: string, bisecting?: string): Promise<void> => {
  const adminDir = `${ctx.layout.gitDir}/worktrees/${id}`;
  await ctx.fs.writeUtf8(`${adminDir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.writeUtf8(`${adminDir}/gitdir`, `${ctx.layout.workDir}/${id}/.git\n`);
  if (bisecting === undefined) return;
  await ctx.fs.writeUtf8(`${adminDir}/BISECT_LOG`, 'git bisect start\n');
  await ctx.fs.writeUtf8(`${adminDir}/BISECT_START`, `${bisecting}\n`);
};

describe('worktreeBisecting', () => {
  const sut = worktreeBisecting;

  describe('Given two linked worktrees both bisecting the branch', () => {
    describe('When the bisecting worktree is looked up', () => {
      it('Then the first by sorted worktree path is returned, not the first git meets in its directory walk', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await addLinkedWorktree(ctx, 'wt-b', 'sidecar');
        await addLinkedWorktree(ctx, 'wt-a', 'sidecar');

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBe(`${ctx.layout.workDir}/wt-a`);
      });
    });
  });

  describe('Given a bare main checkout carrying bisect state', () => {
    describe('When the bisecting worktree is looked up', () => {
      it('Then it is skipped', async () => {
        // Arrange
        const base = await seedDetachedRepo();
        await writeState(base, 'BISECT_LOG', 'git bisect start\n');
        await writeState(base, 'BISECT_START', 'sidecar\n');
        const ctx: Context = { ...base, layout: { ...base.layout, bare: true } };

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a worktree whose BISECT_START stands without a BISECT_LOG', () => {
    describe('When the bisecting worktree is looked up', () => {
      it('Then it is skipped', async () => {
        // Arrange
        const ctx = await seedDetachedRepo();
        await writeState(ctx, 'BISECT_START', 'sidecar\n');

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a worktree holding the branch only through its HEAD', () => {
    describe('When the bisecting worktree is looked up', () => {
      it('Then none is returned', async () => {
        // Arrange
        const ctx = await seedRepo().then((seeded) => seeded.ctx);
        await writeSymbolicRef(ctx, 'HEAD' as RefName, SIDECAR);

        // Act
        const result = await sut(ctx, SIDECAR);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});
