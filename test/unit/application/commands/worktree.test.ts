import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { mv } from '../../../../src/application/commands/mv.js';
import {
  worktreeAdd,
  worktreeList,
  worktreeMove,
  worktreeRemove,
} from '../../../../src/application/commands/worktree.js';
import { deriveWorktreeContext } from '../../../../src/application/primitives/internal/worktree-context.js';
import { readTree } from '../../../../src/application/primitives/read-tree.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { permissionDenied, TsgitError } from '../../../../src/domain/error.js';
import { latin1Text } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext, seedMaxTreeDepth } from '../primitives/fixtures.js';
import { withReftableStorage } from '../primitives/reftable-fixtures.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const seedWithCommit = async (): Promise<{ ctx: Context; commitId: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const c = await commit(ctx, { message: 'first', author });
  return { ctx, commitId: c.id };
};

/** The bytes of a file, one character each. */
const latin1Of = async (ctx: Context, path: string): Promise<string> =>
  latin1Text(await ctx.fs.read(path));

const expectError = async (fn: () => Promise<unknown>, code: string): Promise<void> => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe(code);
};

const expectErrorData = async (
  fn: () => Promise<unknown>,
  expected: Record<string, unknown>,
): Promise<void> => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data).toMatchObject(expected);
};

const adminFile = (ctx: Context, id: string, name: string): string =>
  `${ctx.layout.gitDir}/worktrees/${id}/${name}`;

const reflogLineCount = async (ctx: Context, id: string): Promise<number> =>
  (await ctx.fs.readUtf8(adminFile(ctx, id, 'logs/HEAD'))).split('\n').filter((l) => l !== '')
    .length;

const reflogLines = async (ctx: Context, id: string): Promise<ReadonlyArray<string>> =>
  (await ctx.fs.readUtf8(adminFile(ctx, id, 'logs/HEAD'))).split('\n').filter((l) => l !== '');

describe('worktreeList', () => {
  describe('Given a repository with only the main worktree', () => {
    describe('When worktreeList runs', () => {
      it('Then it returns the structured entries', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');

        // Act
        const result = await worktreeList(ctx);

        // Assert
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]).toMatchObject({ branch: 'refs/heads/main', main: true });
      });
    });
  });

  describe('Given a path that is not a repository', () => {
    describe('When worktreeList runs', () => {
      it('Then it throws NOT_A_REPOSITORY', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act + Assert
        await expectError(() => worktreeList(ctx), 'NOT_A_REPOSITORY');
      });
    });
  });

  describe('Given a malformed core.maxTreeDepth', () => {
    describe('When worktreeList runs', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE — the gateWorktree prologue covers list too', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        await seedMaxTreeDepth(ctx, '2.5');

        // Act + Assert
        await expectError(() => worktreeList(ctx), 'CONFIG_BAD_NUMERIC_VALUE');
      });
    });
  });
});

describe('worktreeMove / worktreeRemove — repo-settings class boundary', () => {
  describe('Given a malformed core.maxTreeDepth and a nonexistent worktree name', () => {
    describe('When worktreeMove runs', () => {
      it('Then it dies on the class, not on "not a worktree"', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await seedMaxTreeDepth(ctx, '2.5');

        // Act + Assert
        await expectError(() => worktreeMove(ctx, 'nope', 'elsewhere'), 'CONFIG_BAD_NUMERIC_VALUE');
      });
    });

    describe('When worktreeRemove runs', () => {
      it('Then it dies on the class, not on "not a worktree"', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await seedMaxTreeDepth(ctx, '2.5');

        // Act + Assert
        await expectError(() => worktreeRemove(ctx, 'nope'), 'CONFIG_BAD_NUMERIC_VALUE');
      });
    });
  });
});

describe('worktreeAdd', () => {
  describe('Given a repo and no commit-ish or branch', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it creates a branch named after the path basename', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt' });

        // Assert
        expect(result).toMatchObject({
          path: '/repo/wt',
          branch: 'refs/heads/wt',
          detached: false,
          head: commitId,
        });
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'HEAD'))).toBe(
          'ref: refs/heads/wt\n',
        );
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'commondir'))).toBe('../..\n');
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'ORIG_HEAD'))).toBe(`${commitId}\n`);
        expect(await ctx.fs.readUtf8(`/repo/wt/.git`)).toBe(
          `gitdir: ${ctx.layout.gitDir}/worktrees/${result.id}\n`,
        );
        expect(await ctx.fs.exists('/repo/wt/a.txt')).toBe(true);
        expect(await ctx.fs.exists(adminFile(ctx, result.id, 'index'))).toBe(true);
        expect(await reflogLineCount(ctx, result.id)).toBe(2);
      });
    });
  });

  describe('Given a repo and a -b branch option', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it creates the named branch', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt2', branch: 'feat' });

        // Assert
        expect(result.branch).toBe('refs/heads/feat');
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'HEAD'))).toBe(
          'ref: refs/heads/feat\n',
        );
      });
    });
  });

  describe('Given a repo and a commit-ish that names an existing branch', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it checks out that branch without creating a new one', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await branchCreate(ctx, { name: 'topic' });

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt3', commitish: 'topic' });

        // Assert
        expect(result.branch).toBe('refs/heads/topic');
        expect(result.detached).toBe(false);
        expect(await reflogLineCount(ctx, result.id)).toBe(2);
      });
    });
  });

  describe('Given a repo and --detach', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it creates a detached worktree with a single reflog entry', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt4', detach: true });

        // Assert
        expect(result.detached).toBe(true);
        expect(result.branch).toBeUndefined();
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'HEAD'))).toBe(`${commitId}\n`);
        expect(await reflogLineCount(ctx, result.id)).toBe(1);
      });
    });
  });

  describe('Given a path holding a byte that is not UTF-8', () => {
    describe('When worktreeAdd runs', () => {
      it('Then the gitdir file and the .git file hold the byte', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const sut = worktreeAdd;

        // Act
        const result = await sut(ctx, { path: 'w\uDCE9', detach: true });

        // Assert
        expect(await latin1Of(ctx, adminFile(ctx, result.id, 'gitdir'))).toBe('/repo/w\xE9/.git\n');
        expect(await latin1Of(ctx, '/repo/w\uDCE9/.git')).toBe(
          'gitdir: /repo/.git/worktrees/w\xE9\n',
        );
      });
    });
  });

  describe('Given a path that resolves to the filesystem root', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it refuses with INVALID_OPTION carrying the command and reason', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act + Assert
        await expectErrorData(() => worktreeAdd(ctx, { path: '/' }), {
          code: 'INVALID_OPTION',
          option: 'worktree add',
          reason: "invalid worktree path '/'",
        });
      });
    });
  });

  describe('Given an empty path', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it refuses with WORKTREE_PATH_EXISTS naming the empty path', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act + Assert
        await expectErrorData(() => worktreeAdd(ctx, { path: '' }), {
          code: 'WORKTREE_PATH_EXISTS',
          path: '',
        });
      });
    });
  });

  describe('Given an existing but empty target directory', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it creates the worktree in place', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await ctx.fs.mkdir('/repo/empty-dir');

        // Act
        const result = await worktreeAdd(ctx, { path: 'empty-dir' });

        // Assert
        expect(result.path).toBe('/repo/empty-dir');
        expect(result.branch).toBe('refs/heads/empty-dir');
      });
    });
  });

  describe('Given a commit-ish that is a raw commit id, not a branch', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it creates a detached worktree at that commit', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt-oid', commitish: commitId });

        // Assert
        expect(result.detached).toBe(true);
        expect(result.branch).toBeUndefined();
        expect(result.head).toBe(commitId);
      });
    });
  });

  describe('Given a branch already used by another worktree and force', () => {
    describe('When worktreeAdd checks it out', () => {
      it('Then it reuses the branch instead of refusing', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, {
          path: 'wt-shared-branch',
          commitish: 'main',
          force: true,
        });

        // Assert
        expect(result.branch).toBe('refs/heads/main');
        expect(result.detached).toBe(false);
      });
    });
  });

  describe('Given two worktrees whose paths share a basename', () => {
    describe('When the second is added', () => {
      it('Then its admin id is disambiguated with a numeric suffix', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const first = await worktreeAdd(ctx, { path: 'left/shared', branch: 'left' });

        // Act
        const second = await worktreeAdd(ctx, { path: 'right/shared', branch: 'right' });

        // Assert
        expect(first.id).toBe('shared');
        expect(second.id).toBe('shared1');
      });
    });
  });

  describe('Given the first worktree of a repository', () => {
    describe('When worktreeAdd runs', () => {
      it('Then the admin id equals the path basename with no phantom taken ids', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'Stryker was here', detach: true });

        // Assert
        expect(result.id).toBe('Stryker was here');
      });
    });
  });

  describe('Given a previous checkout of branch side', () => {
    const leaveSide = async (): Promise<Context> => {
      const { ctx } = await seedWithCommit();
      await branchCreate(ctx, { name: 'side' });
      await checkout(ctx, { rev: 'side' });
      await checkout(ctx, { rev: '-' });
      return ctx;
    };

    describe.each(['-', '@{-1}'])('When worktreeAdd starts at %j', (commitish) => {
      it('Then the worktree is attached to side', async () => {
        // Arrange
        const ctx = await leaveSide();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt-prior', commitish });

        // Assert
        expect(result).toMatchObject({ branch: 'refs/heads/side', detached: false });
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'HEAD'))).toBe(
          'ref: refs/heads/side\n',
        );
      });
    });

    describe('When worktreeAdd creates a new branch from `-`', () => {
      it('Then the new branch starts at side', async () => {
        // Arrange
        const ctx = await leaveSide();
        const side = await resolveRef(ctx, 'refs/heads/side' as RefName);

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt-new', commitish: '-', branch: 'fresh' });

        // Assert
        expect(result).toMatchObject({ branch: 'refs/heads/fresh', head: side });
      });
    });
  });

  describe('Given a reftable repository', () => {
    describe('When worktreeAdd lays down the admin dir', () => {
      it('Then it writes the HEAD and refs/heads stubs git needs to recognise it', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await init(ctx);
        await getRefStore(ctx).applyRefUpdates([
          { kind: 'setSymbolic', name: 'HEAD' as RefName, target: 'refs/heads/main' as RefName },
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const { id: commitId } = await commit(ctx, { message: 'first', author });

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt-reftable' });

        // Assert
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'HEAD'))).toBe(
          'ref: refs/heads/.invalid\n',
        );
        expect(await ctx.fs.readUtf8(adminFile(ctx, result.id, 'refs/heads'))).toBe(
          'this repository uses the reftable format\n',
        );
        expect(result.head).toBe(commitId);
      });
    });
  });

  describe('Given a files repository', () => {
    describe('When worktreeAdd lays down the admin dir', () => {
      it('Then it makes an empty refs directory', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const sut = worktreeAdd;

        // Act
        const result = await sut(ctx, { path: 'wt-files' });

        // Assert
        expect(await ctx.fs.readdir(adminFile(ctx, result.id, 'refs'))).toStrictEqual([]);
      });

      it('Then it writes no refs/heads stub', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt-files' });

        // Assert
        expect(await ctx.fs.exists(adminFile(ctx, result.id, 'refs/heads'))).toBe(false);
      });
    });
  });

  describe('Given a branch-mode add', () => {
    describe('When worktreeAdd writes the HEAD reflog', () => {
      it('Then it records an empty-message set then reset: moving to HEAD', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt-reflog' });

        // Assert
        const lines = await reflogLines(ctx, result.id);
        const setLine = lines[0] ?? '';
        const resetLine = lines[1] ?? '';
        expect(setLine.split('\t')).toHaveLength(1);
        expect(resetLine.split('\t')[1]).toBe('reset: moving to HEAD');
      });
    });
  });

  describe('Given a start tree whose blob is missing from the object store', () => {
    describe('When worktreeAdd fails to materialise', () => {
      it('Then it does not leak the per-worktree index lock', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithCommit();
        const tree = await readTree(ctx, commitId);
        const [blob] = tree.entries;
        if (blob === undefined) throw new Error('expected a tree entry');
        const blobOid = blob.id;
        await ctx.fs.rm(`${ctx.layout.gitDir}/objects/${blobOid.slice(0, 2)}/${blobOid.slice(2)}`);

        // Act
        let threw = false;
        try {
          await worktreeAdd(ctx, { path: 'wt-fail' });
        } catch {
          threw = true;
        }

        // Assert
        expect(threw).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/worktrees/wt-fail/index.lock`)).toBe(
          false,
        );
      });
    });
  });

  describe('Given a worktree-scoped fs adapter that refuses the directory', () => {
    describe('When worktreeAdd runs', () => {
      it('Then no admin entry is left', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const refusing: Context = {
          ...ctx,
          worktreeFs: () => ({
            ...ctx.fs,
            exists: ctx.fs.exists.bind(ctx.fs),
            mkdir: async (path) => {
              throw permissionDenied(path);
            },
          }),
        };

        // Act
        await expectErrorData(
          () => worktreeAdd(refusing, { path: '/repo/refused', detach: true }),
          { code: 'PERMISSION_DENIED', path: '/repo/refused' },
        );

        // Assert
        expect(await ctx.fs.readdir(`${ctx.layout.gitDir}/worktrees`)).toStrictEqual([]);
      });
    });
  });

  describe('Given a -b branch that already exists', () => {
    describe('When worktreeAdd runs with force', () => {
      it('Then it resets the branch and creates the worktree', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await branchCreate(ctx, { name: 'dup' });

        // Act
        const result = await worktreeAdd(ctx, { path: 'wt6b', branch: 'dup', force: true });

        // Assert
        expect(result.branch).toBe('refs/heads/dup');
      });
    });
  });

  describe('Given a request worktreeAdd must refuse before creating anything', () => {
    describe('When worktreeAdd runs', () => {
      it.each([
        {
          label: 'a non-empty target directory',
          setup: async (ctx: Context): Promise<void> => {
            await ctx.fs.writeUtf8('/repo/taken/keep.txt', 'x');
          },
          options: { path: 'taken' },
          code: 'WORKTREE_PATH_EXISTS',
        },
        {
          label: 'a -b branch that already exists',
          setup: async (ctx: Context): Promise<void> => {
            await branchCreate(ctx, { name: 'dup' });
          },
          options: { path: 'wt6', branch: 'dup' },
          code: 'BRANCH_EXISTS',
        },
        {
          label: 'a commit-ish branch already checked out by the main worktree',
          setup: async (): Promise<void> => {
            // no extra setup — the main worktree already has `main` checked out
          },
          options: { path: 'wt7', commitish: 'main' },
          code: 'BRANCH_CHECKED_OUT',
        },
      ])('Then it refuses with $code for $label', async ({ setup, options, code }) => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await setup(ctx);

        // Act + Assert
        await expectError(() => worktreeAdd(ctx, options), code);
      });
    });
  });

  describe('Given a malformed core.maxTreeDepth', () => {
    describe('When worktreeAdd runs', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE via the gateWorktree prologue', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await seedMaxTreeDepth(ctx, '2.5');

        // Act + Assert
        await expectError(() => worktreeAdd(ctx, { path: 'wt-gate' }), 'CONFIG_BAD_NUMERIC_VALUE');
      });
    });
  });
});

describe('worktreeMove', () => {
  describe('Given a linked worktree', () => {
    describe('When worktreeMove runs', () => {
      it('Then it relocates the dir and re-points the admin gitdir', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wm' });

        // Act
        const result = await worktreeMove(ctx, 'wm', 'wm-moved');

        // Assert
        expect(result).toEqual({ from: '/repo/wm', to: '/repo/wm-moved', id: added.id });
        expect(await ctx.fs.readUtf8(adminFile(ctx, added.id, 'gitdir'))).toBe(
          '/repo/wm-moved/.git\n',
        );
        expect(await ctx.fs.exists('/repo/wm-moved/a.txt')).toBe(true);
        expect(await ctx.fs.exists('/repo/wm/.git')).toBe(false);
      });
    });
  });

  describe('Given a destination holding a byte that is not UTF-8', () => {
    describe('When worktreeMove runs', () => {
      it('Then the gitdir file holds the byte', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wm', detach: true });
        const sut = worktreeMove;

        // Act
        await sut(ctx, 'wm', 'w\uDCE9');

        // Assert
        expect(await latin1Of(ctx, adminFile(ctx, added.id, 'gitdir'))).toBe('/repo/w\xE9/.git\n');
      });
    });
  });

  describe('Given a worktree-scoped fs adapter', () => {
    describe('When worktreeMove renames the directory', () => {
      it('Then it confines the rename fs to exactly the source and destination paths', async () => {
        // Arrange — an adapter that scopes the fs by path records every scope it
        // is handed; the rename must be confined to [from, to], not an empty scope.
        const { ctx } = await seedWithCommit();
        await worktreeAdd(ctx, { path: 'wm-scope' });
        const scopeCalls: Array<string | ReadonlyArray<string>> = [];
        const scopedCtx: Context = {
          ...ctx,
          worktreeFs: (worktreePath) => {
            scopeCalls.push(worktreePath);
            return ctx.fs;
          },
        };

        // Act
        await worktreeMove(scopedCtx, 'wm-scope', 'wm-scope-moved');

        // Assert
        expect(scopeCalls).toContainEqual(['/repo/wm-scope', '/repo/wm-scope-moved']);
      });
    });
  });

  describe('Given the main worktree', () => {
    describe('When worktreeMove runs', () => {
      it('Then it refuses with INVALID_OPTION carrying the command and reason', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act + Assert — seedWithCommit always yields a work tree.
        await expectErrorData(() => worktreeMove(ctx, ctx.layout.workDir as string, 'x'), {
          code: 'INVALID_OPTION',
          option: 'worktree move',
          reason: 'cannot operate on the main working tree',
        });
      });
    });
  });

  describe('Given a request worktreeMove must refuse before relocating anything', () => {
    describe('When worktreeMove runs', () => {
      it.each([
        {
          label: 'a path that is not a worktree',
          setup: async (): Promise<void> => {},
          from: 'nope',
          to: 'x',
          code: 'NOT_A_WORKTREE',
        },
        {
          label: 'a locked worktree, without force',
          setup: async (ctx: Context): Promise<void> => {
            const added = await worktreeAdd(ctx, { path: 'wm2' });
            await ctx.fs.writeUtf8(adminFile(ctx, added.id, 'locked'), '');
          },
          from: 'wm2',
          to: 'wm2-moved',
          code: 'WORKTREE_LOCKED',
        },
        {
          label: 'a non-empty destination',
          setup: async (ctx: Context): Promise<void> => {
            await worktreeAdd(ctx, { path: 'wm3' });
            await ctx.fs.writeUtf8('/repo/dest/keep.txt', 'x');
          },
          from: 'wm3',
          to: 'dest',
          code: 'WORKTREE_PATH_EXISTS',
        },
      ])('Then it refuses with $code for $label', async ({ setup, from, to, code }) => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await setup(ctx);

        // Act + Assert
        await expectError(() => worktreeMove(ctx, from, to), code);
      });
    });
  });

  describe('Given a locked worktree', () => {
    describe('When worktreeMove runs with force', () => {
      it('Then it relocates the worktree anyway', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wm4' });
        await ctx.fs.writeUtf8(adminFile(ctx, added.id, 'locked'), '');

        // Act
        const result = await worktreeMove(ctx, 'wm4', 'wm4-moved', { force: true });

        // Assert
        expect(result.to).toBe('/repo/wm4-moved');
        expect(await ctx.fs.exists('/repo/wm4-moved/a.txt')).toBe(true);
      });
    });
  });
});

describe('worktreeRemove', () => {
  describe('Given a clean linked worktree', () => {
    describe('When worktreeRemove runs', () => {
      it('Then it deletes the dir + admin dir and leaves the branch', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wr' });

        // Act
        const result = await worktreeRemove(ctx, 'wr');

        // Assert
        expect(result.id).toBe(added.id);
        expect(await ctx.fs.exists('/repo/wr')).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/worktrees/${added.id}`)).toBe(false);
        await expect(resolveRef(ctx, 'refs/heads/wr' as RefName)).resolves.toBeDefined();
      });
    });
  });

  describe('Given the last linked worktree', () => {
    describe('When worktreeRemove runs', () => {
      it('Then the directory that held its admin entry goes too', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await worktreeAdd(ctx, { path: 'last' });
        const sut = worktreeRemove;

        // Act
        await sut(ctx, 'last');

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/worktrees`)).toBe(false);
      });
    });
  });

  describe('Given three linked worktrees', () => {
    describe('When all three are removed at once', () => {
      it('Then no removal is refused and no worktrees directory is left', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const names = ['wr-a', 'wr-b', 'wr-c'];
        for (const name of names) await worktreeAdd(ctx, { path: name, detach: true });
        const sut = worktreeRemove;

        // Act
        const result = await Promise.all(names.map((name) => sut(ctx, name)));

        // Assert
        expect(result.map(({ id }) => id)).toEqual(names);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/worktrees`)).toBe(false);
      });
    });
  });

  describe('Given a second linked worktree', () => {
    describe('When worktreeRemove runs on the first', () => {
      it('Then the admin entry of the second stays', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await worktreeAdd(ctx, { path: 'first' });
        const { id } = await worktreeAdd(ctx, { path: 'second' });
        const sut = worktreeRemove;

        // Act
        await sut(ctx, 'first');

        // Assert
        const left = await ctx.fs.readdir(`${ctx.layout.gitDir}/worktrees`);
        expect(left.map(({ name }) => name)).toStrictEqual([id]);
      });
    });
  });

  describe('Given a worktree with an untracked file', () => {
    describe('When worktreeRemove runs without force', () => {
      it('Then it refuses with WORKTREE_DIRTY', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await worktreeAdd(ctx, { path: 'wr2' });
        await ctx.fs.writeUtf8('/repo/wr2/extra.txt', 'untracked');

        // Act + Assert
        await expectError(() => worktreeRemove(ctx, 'wr2'), 'WORKTREE_DIRTY');
      });
    });

    describe('When worktreeRemove runs without force on a worktree holding a staged move', () => {
      it('Then it refuses with WORKTREE_DIRTY', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wr-mv' });
        const child = deriveWorktreeContext(ctx, added.id, added.path);
        await mv(child, ['a.txt'], 'b.txt');

        // Act + Assert
        await expectError(() => worktreeRemove(ctx, 'wr-mv'), 'WORKTREE_DIRTY');
      });
    });

    describe('When worktreeRemove runs with force', () => {
      it('Then it removes the worktree anyway', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        await worktreeAdd(ctx, { path: 'wr3' });
        await ctx.fs.writeUtf8('/repo/wr3/extra.txt', 'untracked');

        // Act
        await worktreeRemove(ctx, 'wr3', { force: true });

        // Assert
        expect(await ctx.fs.exists('/repo/wr3')).toBe(false);
      });
    });
  });

  describe('Given the main worktree', () => {
    describe('When worktreeRemove runs', () => {
      it('Then it refuses with INVALID_OPTION carrying the command and reason', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();

        // Act + Assert — seedWithCommit always yields a work tree.
        await expectErrorData(() => worktreeRemove(ctx, ctx.layout.workDir as string), {
          code: 'INVALID_OPTION',
          option: 'worktree remove',
          reason: 'cannot operate on the main working tree',
        });
      });
    });
  });

  describe('Given a locked linked worktree', () => {
    describe('When worktreeRemove runs without force', () => {
      it('Then it refuses with WORKTREE_LOCKED', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wrl' });
        await ctx.fs.writeUtf8(adminFile(ctx, added.id, 'locked'), '');

        // Act + Assert
        await expectErrorData(() => worktreeRemove(ctx, 'wrl'), {
          code: 'WORKTREE_LOCKED',
          path: '/repo/wrl',
          reason: '',
        });
      });
    });

    describe('When worktreeRemove runs with force', () => {
      it('Then it removes the worktree anyway', async () => {
        // Arrange
        const { ctx } = await seedWithCommit();
        const added = await worktreeAdd(ctx, { path: 'wrl2' });
        await ctx.fs.writeUtf8(adminFile(ctx, added.id, 'locked'), '');

        // Act
        await worktreeRemove(ctx, 'wrl2', { force: true });

        // Assert
        expect(await ctx.fs.exists('/repo/wrl2')).toBe(false);
      });
    });
  });
});
