import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { synthesizeTreeFromIndex } from '../../../../src/application/primitives/synthesize-tree-from-index.js';
import { walkTree } from '../../../../src/application/primitives/walk-tree.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeSymbolicRef } from '../../../../src/application/primitives/write-symbolic-ref.js';
import * as writeTreeMod from '../../../../src/application/primitives/write-tree.js';
import { carriedCacheTreeOf } from '../../../../src/domain/git-index/cache-tree-update.js';
import type { GitIndex, IndexEntry } from '../../../../src/domain/git-index/index.js';
import { STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import { TsgitError } from '../../../../src/domain/index.js';
import { bytesToHex } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  FilePath,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import type { HookResult, HookRunner } from '../../../../src/ports/hook-runner.js';
import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import { gpgSignerStub, stubCommandRunner } from '../primitives/helpers/stub-command-runner.js';
import { seedIndex } from './add-index-fixtures.js';
import { asBareContext } from './fixtures.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

/** A root commit unrelated to the branch — a real head a merge resolution can record. */
const sideCommit = async (ctx: Context): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree: await writeTreeMod.writeTree(ctx, []),
      parents: [],
      author,
      committer: author,
      message: 'side\n',
      extraHeaders: [],
    },
  });

const seed = async (workingTree: Readonly<Record<string, string>> = { 'a.txt': 'a' }) => {
  const ctx = createMemoryContext();
  await init(ctx);
  for (const [path, content] of Object.entries(workingTree)) {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);
  }
  await add(ctx, Object.keys(workingTree));
  return ctx;
};

const indexEntryOf = (path: string, id: ObjectId, pathBytes?: Uint8Array): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: { ...STAGE0_FLAGS },
  path: path as FilePath,
  ...(pathBytes === undefined ? {} : { pathBytes }),
});

const committedLeafPathHex = async (ctx: Context, commitId: ObjectId): Promise<string[]> => {
  const head = await readObject(ctx, commitId);
  if (head.type !== 'commit') throw new Error('expected a commit');
  const out: string[] = [];
  for await (const entry of walkTree(ctx, head.data.tree, { recursive: true, pathBytes: true })) {
    if (entry.mode !== FILE_MODE.DIRECTORY) out.push(bytesToHex(entry.pathBytes as Uint8Array));
  }
  return out;
};

const collectRootNames = async (ctx: Context, treeId: ObjectId): Promise<string[]> => {
  const out: string[] = [];
  for await (const entry of walkTree(ctx, treeId, { recursive: false, pathBytes: true })) {
    out.push(bytesToHex(entry.pathBytes as Uint8Array));
  }
  return out;
};

const expectError = async (fn: () => Promise<unknown>, code: string): Promise<TsgitError> => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe(code);
  return caught as TsgitError;
};

describe('commit — cherry-pick resolution', () => {
  const seedCommitted = async (): Promise<{ ctx: Context; base: ObjectId }> => {
    const ctx = await seed({ 'a.txt': 'a\n' });
    const base = await commit(ctx, { message: 'base', author });
    return { ctx, base: base.id };
  };

  describe('Given CHERRY_PICK_HEAD set and an empty message (MERGE_MSG fallback)', () => {
    describe('When commit resolves it', () => {
      it('Then single-parent, comments stripped, state cleared, cherry-pick reflog', async () => {
        // Arrange
        const { ctx, base } = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'resolved\n');
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`, `${base}\n`);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/MERGE_MSG`,
          'picked msg\n\n# Conflicts:\n#\ta.txt\n',
        );

        // Act
        const result = await commit(ctx, { message: '', author });

        // Assert
        expect(result.parents).toEqual([base]); // CHERRY_PICK_HEAD NOT a second parent
        const data = await readObject(ctx, result.id);
        if (data.type === 'commit') expect(data.data.message).toBe('picked msg\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
        const reflog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(reflog.some((e) => e.message === 'commit (cherry-pick): picked msg')).toBe(true);
      });
    });
  });

  describe('Given CHERRY_PICK_HEAD set and an explicit message', () => {
    describe('When commit resolves it', () => {
      it('Then uses the explicit message with a cherry-pick reflog', async () => {
        // Arrange
        const { ctx, base } = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'resolved\n');
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`, `${base}\n`);

        // Act
        const result = await commit(ctx, { message: 'explicit', author });

        // Assert
        expect(result.parents).toEqual([base]);
        const data = await readObject(ctx, result.id);
        if (data.type === 'commit') expect(data.data.message).toBe('explicit\n');
        const reflog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(reflog.some((e) => e.message === 'commit (cherry-pick): explicit')).toBe(true);
      });
    });
  });
});

describe('commit — cherry-pick and rebase pick stops', () => {
  const picker: AuthorIdentity = {
    name: 'Pat',
    email: 'pat@example.com',
    timestamp: 1_600_000_000,
    timezoneOffset: '+0200',
  };
  const configuredIdentity = '[user]\n  name = Grace\n  email = grace@example.com\n';

  const pickedCommit = async (ctx: Context, parent: ObjectId): Promise<ObjectId> =>
    writeObject(ctx, {
      type: 'commit',
      id: '' as ObjectId,
      data: {
        tree: await writeTreeMod.writeTree(ctx, []),
        parents: [parent],
        author: picker,
        committer: picker,
        message: 'picked\n',
        extraHeaders: [],
      },
    });

  interface StopSetup {
    readonly rebaseDir: boolean;
    readonly rebaseHead: 'same' | 'other' | 'none';
  }

  const seedStop = async (setup: StopSetup) => {
    const ctx = await seed({ 'a.txt': 'a\n' });
    const base = (await commit(ctx, { message: 'base', author })).id;
    const picked = await pickedCommit(ctx, base);
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, configuredIdentity);
    __resetConfigCacheForTests();
    const gitDir = ctx.layout.gitDir;
    await ctx.fs.writeUtf8(`${gitDir}/CHERRY_PICK_HEAD`, `${picked}\n`);
    if (setup.rebaseDir)
      await ctx.fs.writeUtf8(`${gitDir}/rebase-merge/head-name`, 'refs/heads/main\n');
    if (setup.rebaseHead === 'same') await ctx.fs.writeUtf8(`${gitDir}/REBASE_HEAD`, `${picked}\n`);
    if (setup.rebaseHead === 'other') await ctx.fs.writeUtf8(`${gitDir}/REBASE_HEAD`, `${base}\n`);
    return { ctx, base, picked };
  };

  const lastReflogMessage = async (ctx: Context): Promise<string | undefined> =>
    (await readReflog(ctx, 'refs/heads/main' as RefName)).at(-1)?.message;

  const stopSetup: StopSetup = {
    rebaseDir: true,
    rebaseHead: 'same',
  };

  describe('Given CHERRY_PICK_HEAD and the rebase state naming it', () => {
    describe('When commit runs', () => {
      it('Then the reflog reads commit (rebase)', async () => {
        // Arrange
        const { ctx } = await seedStop(stopSetup);
        const sut = commit;

        // Act
        await sut(ctx, { message: 'picked', allowEmpty: true });

        // Assert
        expect(await lastReflogMessage(ctx)).toBe('commit (rebase): picked');
      });
    });
  });

  describe.each([
    ['REBASE_HEAD names another commit', { ...stopSetup, rebaseHead: 'other' as const }],
    ['there is no REBASE_HEAD', { ...stopSetup, rebaseHead: 'none' as const }],
    ['there is no rebase-merge directory', { ...stopSetup, rebaseDir: false }],
  ])('Given CHERRY_PICK_HEAD and %s', (_label, setup) => {
    describe('When commit runs', () => {
      it('Then the reflog reads commit (cherry-pick)', async () => {
        // Arrange
        const { ctx } = await seedStop(setup);
        const sut = commit;

        // Act
        await sut(ctx, { message: 'picked', allowEmpty: true });

        // Assert
        expect(await lastReflogMessage(ctx)).toBe('commit (cherry-pick): picked');
      });
    });
  });

  describe('Given CHERRY_PICK_HEAD naming a commit by another author and no explicit author', () => {
    describe.each([
      ['a rebase stop', stopSetup],
      ['a plain cherry-pick', { ...stopSetup, rebaseDir: false, rebaseHead: 'none' as const }],
    ])('When commit runs at %s', (_label, setup) => {
      it("Then the author is the picked commit's and the committer the configured identity", async () => {
        // Arrange
        const { ctx } = await seedStop(setup);
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'picked', allowEmpty: true });

        // Assert
        const data = await readObject(ctx, result.id);
        if (data.type !== 'commit') throw new Error('expected a commit object');
        expect(data.data.author).toEqual(picker);
        expect(data.data.committer.name).toBe('Grace');
        expect(data.data.committer.email).toBe('grace@example.com');
      });
    });
  });

  describe('Given CHERRY_PICK_HEAD and an explicit author', () => {
    describe('When commit runs', () => {
      it('Then the explicit author wins', async () => {
        // Arrange
        const { ctx } = await seedStop(stopSetup);
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'picked', author, allowEmpty: true });

        // Assert
        const data = await readObject(ctx, result.id);
        if (data.type !== 'commit') throw new Error('expected a commit object');
        expect(data.data.author).toEqual(author);
      });
    });
  });
});

describe('commit — revert resolution', () => {
  const seedCommitted = async (): Promise<{ ctx: Context; base: ObjectId }> => {
    const ctx = await seed({ 'a.txt': 'a\n' });
    const base = await commit(ctx, { message: 'base', author });
    return { ctx, base: base.id };
  };

  describe('Given REVERT_HEAD set and an empty message (MERGE_MSG fallback)', () => {
    describe('When commit resolves it', () => {
      it('Then single-parent, comments stripped, state cleared, plain `commit:` reflog', async () => {
        // Arrange
        const { ctx, base } = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'reverted\n');
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/REVERT_HEAD`, `${base}\n`);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/MERGE_MSG`,
          'Revert "x"\n\n# Conflicts:\n#\ta.txt\n',
        );

        // Act
        const result = await commit(ctx, { message: '', author });

        // Assert
        expect(result.parents).toEqual([base]); // REVERT_HEAD NOT a second parent
        const data = await readObject(ctx, result.id);
        if (data.type === 'commit') expect(data.data.message).toBe('Revert "x"\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REVERT_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
        const reflog = await readReflog(ctx, 'refs/heads/main' as RefName);
        // git writes a plain `commit:` reflog for a resolved revert (not `commit (revert):`).
        expect(reflog.some((e) => e.message === 'commit: Revert "x"')).toBe(true);
        expect(reflog.some((e) => e.message.startsWith('commit (revert)'))).toBe(false);
      });
    });
  });

  describe('Given REVERT_HEAD set and a no-change resolution', () => {
    describe('When commit runs without allowEmpty', () => {
      it('Then refuses with NOTHING_TO_COMMIT and keeps REVERT_HEAD', async () => {
        // Arrange — index still matches HEAD (the revert resolved to nothing).
        const { ctx, base } = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/REVERT_HEAD`, `${base}\n`);

        // Act + Assert
        await expectError(
          () => commit(ctx, { message: 'Revert "x"', author }),
          'NOTHING_TO_COMMIT',
        );
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REVERT_HEAD`)).toBe(true);
      });
    });

    describe('When commit runs with allowEmpty', () => {
      it('Then commits the empty revert and clears REVERT_HEAD', async () => {
        // Arrange
        const { ctx, base } = await seedCommitted();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/REVERT_HEAD`, `${base}\n`);

        // Act
        const result = await commit(ctx, { message: 'Revert "x"', author, allowEmpty: true });

        // Assert
        expect(result.parents).toEqual([base]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REVERT_HEAD`)).toBe(false);
      });
    });
  });
});

describe('commit', () => {
  describe('Given a staged file + explicit author', () => {
    describe('When commit', () => {
      it('Then returns id and updates HEAD branch', async () => {
        // Arrange
        const ctx = await seed();

        // Act
        const result = await commit(ctx, { message: 'first', author });

        // Assert
        expect(result.id).toMatch(/^[0-9a-f]{40}$/);
        expect(result.parents).toEqual([]);
        expect(result.branch).toBe('refs/heads/main');
        const refContent = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/refs/heads/main`);
        expect(refContent.trim()).toBe(result.id);
      });
    });
  });

  describe('Given a commit that is refused after the index pass', () => {
    const carriedRootOf = async (ctx: Context) =>
      carriedCacheTreeOf((await readIndex(ctx)).extensions, ctx.hashConfig.digestLength);

    describe('When the message is empty without allowEmptyMessage', () => {
      it('Then it throws EMPTY_COMMIT_MESSAGE and the index carries the updated TREE', async () => {
        // Arrange
        const ctx = await seed({ 'a/x': 'x', top: 't' });
        const sut = commit;

        // Act
        const attempt = sut(ctx, { message: '', author });

        // Assert
        await expectError(() => attempt, 'EMPTY_COMMIT_MESSAGE');
        const carried = await carriedRootOf(ctx);
        expect(carried?.entryCount).toBe(2);
        expect(carried?.id).toBe(
          await synthesizeTreeFromIndex(ctx, (await readIndex(ctx)).entries),
        );
      });
    });

    describe('When a stat-only re-add leaves nothing to commit', () => {
      it('Then it throws NOTHING_TO_COMMIT and the index carries a fully valid TREE', async () => {
        // Arrange
        const ctx = await seed({ 'a/x': 'x', top: 't' });
        await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/top`, 't');
        await add(ctx, ['top']);
        const sut = commit;

        // Act
        const attempt = sut(ctx, { message: 'second', author });

        // Assert
        await expectError(() => attempt, 'NOTHING_TO_COMMIT');
        const carried = await carriedRootOf(ctx);
        expect(carried?.entryCount).toBe(2);
        expect(carried?.children.map((child) => child.entryCount)).toEqual([1]);
      });
    });
  });

  describe('Given a guard condition that must refuse the commit before it writes anything', () => {
    describe('When commit runs', () => {
      it.each([
        {
          label: 'a second commit with no index changes since the last one',
          build: async (): Promise<{ ctx: Context; opts: Parameters<typeof commit>[1] }> => {
            const ctx = await seed();
            await commit(ctx, { message: 'first', author });
            return { ctx, opts: { message: 'second', author } };
          },
          code: 'NOTHING_TO_COMMIT',
        },
        {
          label: 'a whitespace-only message and allowEmptyMessage=false',
          build: async (): Promise<{ ctx: Context; opts: Parameters<typeof commit>[1] }> => ({
            ctx: await seed(),
            opts: { message: '   \n   ', author },
          }),
          code: 'EMPTY_COMMIT_MESSAGE',
        },
        {
          label: 'no author and no config user',
          build: async (): Promise<{ ctx: Context; opts: Parameters<typeof commit>[1] }> => ({
            ctx: await seed(),
            opts: { message: 'x' },
          }),
          code: 'AUTHOR_UNCONFIGURED',
        },
        {
          label: 'a non-repo context',
          build: async (): Promise<{ ctx: Context; opts: Parameters<typeof commit>[1] }> => ({
            ctx: createMemoryContext(),
            opts: { message: 'x', author },
          }),
          code: 'NOT_A_REPOSITORY',
        },
      ])('Then throws $code ($label)', async ({ build, code }) => {
        // Arrange
        const { ctx, opts } = await build();

        // Act + Assert
        await expectError(() => commit(ctx, opts), code);
      });
    });
  });

  describe('Given allowEmpty=true', () => {
    describe('When commit on unchanged tree', () => {
      it('Then succeeds with the same tree', async () => {
        // Arrange
        const ctx = await seed();
        const first = await commit(ctx, { message: 'first', author });

        // Act — same tree, allowEmpty=true means the empty-commit guard is skipped.
        const result = await commit(ctx, { message: 'second', author, allowEmpty: true });

        // Assert — both commits share the tree but produce distinct ids (different message).
        expect(result.tree).toBe(first.tree);
        expect(result.id).not.toBe(first.id);
        expect(result.parents).toEqual([first.id]);
      });
    });
  });

  describe('Given allowEmpty=true and a tracked file rewritten with the same bytes', () => {
    describe('When commit runs', () => {
      it('Then the index is rewritten with the refreshed stat', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(1_800_000_000_000);
          const ctx = await seed();
          await commit(ctx, { message: 'first', author });
          const path = `${ctx.layout.workDir}/a.txt`;
          const content = await ctx.fs.readUtf8(path);
          vi.setSystemTime(1_800_000_010_000);
          await ctx.fs.writeUtf8(path, content);
          vi.setSystemTime(1_800_000_020_000);
          const sut = commit;

          // Act
          await sut(ctx, { message: 'second', author, allowEmpty: true });

          // Assert
          const entry = (await readIndex(ctx)).entries.find(
            (e) => e.path === ('a.txt' as FilePath),
          );
          expect(entry?.mtimeSeconds).toBe(1_800_000_010);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a bare repo', () => {
    describe('When commit', () => {
      it('Then throws WORK_TREE_REQUIRED tagged with operation "commit"', async () => {
        // Arrange
        const ctx = asBareContext(await seed());

        // Act
        const err = await expectError(
          () => commit(ctx, { message: 'x', author }),
          'WORK_TREE_REQUIRED',
        );

        // Assert — kills the StringLiteral mutant on requireWorkTree(ctx, 'commit').
        expect(err.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'commit' });
      });
    });
  });

  describe('Given a present but empty MERGE_HEAD marker', () => {
    describe('When commit', () => {
      it('Then throws OPERATION_IN_PROGRESS for merge', async () => {
        // Arrange — empty file: readMergeHead → undefined, yet the marker file
        // still exists, so assertNoPendingOperation must NOT except 'merge'.
        const ctx = await seed();
        await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, '');

        // Act
        const err = await expectError(
          () => commit(ctx, { message: 'second', author }),
          'OPERATION_IN_PROGRESS',
        );

        // Assert — kills the ConditionalExpression mutant that always excepts 'merge'.
        expect(err.data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'merge' });
      });
    });
  });

  describe('Given a real merge resolution with an unchanged tree', () => {
    describe('When commit', () => {
      it('Then succeeds as a two-parent commit', async () => {
        // Arrange — first commit, then a populated MERGE_HEAD; the index is unchanged
        // so the tree equals HEAD's tree.
        const ctx = await seed();
        const first = await commit(ctx, { message: 'first', author });
        const mergeHead = await sideCommit(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${mergeHead}\n`);

        // Act — the tree-equality guard must be skipped during a merge resolution.
        const result = await commit(ctx, { message: 'merge resolved', author });

        // Assert — kills the ConditionalExpression mutant flipping `mergeHead === undefined`
        // to `true` (which would re-enable the guard and throw NOTHING_TO_COMMIT).
        expect(result.tree).toBe(first.tree);
        expect(result.parents).toEqual([first.id, mergeHead]);
      });
    });
  });

  describe('Given a merge resolution', () => {
    describe('When commit', () => {
      it('Then the branch reflog entry message is "commit (merge): <subject>"', async () => {
        // Arrange — first commit, then a populated MERGE_HEAD so the commit resolves
        // a merge. The reflog message must carry the `commit (merge):` catalogue
        // prefix, not the plain `commit:` prefix and not an empty string.
        const ctx = await seed();
        await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${await sideCommit(ctx)}\n`);

        // Act
        await commit(ctx, { message: 'resolve the merge', author });

        // Assert
        const { readReflog } = await import(
          '../../../../src/application/primitives/reflog-store.js'
        );
        const entries = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(entries[entries.length - 1]?.message).toBe('commit (merge): resolve the merge');
      });
    });
  });

  describe('Given a non-empty user message during a merge resolution', () => {
    describe('When commit', () => {
      it('Then the explicit message wins over MERGE_MSG', async () => {
        // Arrange — both an explicit message and a MERGE_MSG draft are available.
        const ctx = await seed();
        await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${await sideCommit(ctx)}\n`);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'draft from merge');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'changed');
        await add(ctx, ['a.txt']);

        // Act
        const result = await commit(ctx, { message: 'explicit message', author });

        // Assert — kills the LogicalOperator mutant (`||` → `&&`) in resolveCommitMessage.
        const obj = await readObject(ctx, result.id);
        if (obj.type !== 'commit') throw new Error('expected a commit object');
        expect(obj.data.message).toBe('explicit message\n');
      });
    });
  });

  describe('Given a normal commit', () => {
    describe('When commit', () => {
      it('Then the stored message is the user message', async () => {
        // Arrange
        const ctx = await seed();

        // Act
        const result = await commit(ctx, { message: 'plain message', author });

        // Assert — kills the ConditionalExpression mutant flipping the
        // resolveCommitMessage guard to `false` (which would route to MERGE_MSG).
        const obj = await readObject(ctx, result.id);
        if (obj.type !== 'commit') throw new Error('expected a commit object');
        expect(obj.data.message).toBe('plain message\n');
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When commit', () => {
      it('Then HEAD is rewritten in place to the new commit id', async () => {
        // Arrange — first commit, then detach HEAD onto that commit id.
        const ctx = await seed();
        const first = await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${first.id}\n`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'changed');
        await add(ctx, ['a.txt']);

        // Act
        const result = await commit(ctx, { message: 'detached', author });

        // Assert — kills the BlockStatement + StringLiteral mutants on the
        // detached-HEAD write: HEAD file content must be exactly `${id}\n`.
        expect(result.branch).toBeUndefined();
        expect(result.parents).toEqual([first.id]);
        const headContent = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(headContent).toBe(`${result.id}\n`);
      });
    });
  });

  describe('Given a config [user] and no explicit author', () => {
    describe('When commit', () => {
      it('Then the author uses second-granularity timestamp and +0000 offset', async () => {
        // Arrange — only the config user identity is available.
        const ctx = await seed();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[user]\n  name = Grace\n  email = grace@example.com\n',
        );
        __resetConfigCacheForTests();
        const before = Math.floor(Date.now() / 1000);

        // Act
        const result = await commit(ctx, { message: 'configured' });

        // Assert — kills the ArithmeticOperator (`/` → `*`) and StringLiteral
        // (`+0000` → ``) mutants in toAuthor.
        const obj = await readObject(ctx, result.id);
        if (obj.type !== 'commit') throw new Error('expected a commit object');
        const after = Math.ceil(Date.now() / 1000);
        expect(obj.data.author.name).toBe('Grace');
        expect(obj.data.author.timestamp).toBeGreaterThanOrEqual(before);
        expect(obj.data.author.timestamp).toBeLessThanOrEqual(after);
        expect(obj.data.author.timezoneOffset).toBe('+0000');
      });
    });
  });

  describe('Given a stray MERGE_MSG but no merge in progress', () => {
    describe('When commit succeeds', () => {
      it('Then the stray MERGE_MSG is removed, as git unlinks it on every commit', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'leftover draft');

        // Act
        const result = await commit(ctx, { message: 'normal commit', author });

        // Assert — the draft is not the message: no merge was being resolved.
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
        expect(result.parents).toHaveLength(0);
      });
    });
  });

  describe('Given a MERGE_MSG and no marker', () => {
    describe('When commit runs with an empty message', () => {
      it('Then the commit takes the draft without its comment lines and MERGE_MSG is removed', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'draft\n# note\n');
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: '', author });

        // Assert
        const created = await readObject(ctx, result.id);
        expect(created.type === 'commit' && created.data.message).toBe('draft\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a SQUASH_MSG and a MERGE_MSG and no marker', () => {
    describe('When commit runs with an empty message', () => {
      it('Then SQUASH_MSG is prepended', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/SQUASH_MSG`, 'squash\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'merge\n');
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: '', author });

        // Assert
        const created = await readObject(ctx, result.id);
        expect(created.type === 'commit' && created.data.message).toBe('squash\nmerge\n');
      });
    });
  });

  describe('Given neither draft and no marker', () => {
    describe('When commit runs with an empty message', () => {
      it('Then it throws EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange
        const ctx = await seed();
        const sut = commit;

        // Act + Assert
        await expectError(() => sut(ctx, { message: '', author }), 'EMPTY_COMMIT_MESSAGE');
      });
    });
  });

  describe('Given a real merge resolution', () => {
    describe('When commit succeeds', () => {
      it('Then MERGE_HEAD and MERGE_MSG are cleared', async () => {
        // Arrange
        const ctx = await seed();
        await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${await sideCommit(ctx)}\n`);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'merge draft');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'changed');
        await add(ctx, ['a.txt']);

        // Act
        await commit(ctx, { message: 'resolved', author });

        // Assert — the merge-state clear path actually runs and removes the markers.
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a detached HEAD pointing at a non-commit object', () => {
    describe('When commit', () => {
      it('Then the parent-tree falls back to the zero oid and the commit succeeds', async () => {
        // Arrange — detach HEAD onto a blob; getParentTree must return a zero oid
        // for the non-commit parent rather than constructing an empty id.
        const ctx = await seed();
        await commit(ctx, { message: 'first', author });
        const blobId = (await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode('not a commit'),
        })) as ObjectId;
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${blobId}\n`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'changed');
        await add(ctx, ['a.txt']);

        // Act
        const result = await commit(ctx, { message: 'orphan parent', author });

        // Assert — kills the StringLiteral mutant `'0'.repeat(40)` → `''`, which
        // would make ObjectId.from throw INVALID_OBJECT_ID instead of returning.
        expect(result.id).toMatch(/^[0-9a-f]{40}$/);
        expect(result.parents).toEqual([blobId]);
      });
    });
  });
});

describe('commit — raw index path bytes', () => {
  describe('Given an index holding entries whose path bytes are not valid UTF-8', () => {
    describe('When commit', () => {
      it('Then every tree leaf is named by its raw bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('x'),
          id: '' as ObjectId,
        });
        const index: GitIndex = {
          version: 2,
          entries: [
            indexEntryOf('d/y', id),
            indexEntryOf('d/\uFFFD', id, Uint8Array.of(0x64, 0x2f, 0xff)),
            indexEntryOf('\uFFFD.txt', id),
            indexEntryOf('\uFFFD.txt', id, Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74)),
          ],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'raw', author });

        // Assert
        expect((await committedLeafPathHex(ctx, result.id)).sort()).toEqual([
          '642f79',
          '642fff',
          'efbfbd2e747874',
          'ff2e747874',
        ]);
      });
    });
  });

  describe('Given an index holding two children of a directory whose name is not valid UTF-8', () => {
    describe('When commit', () => {
      it('Then one tree entry holds both children', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('x'),
          id: '' as ObjectId,
        });
        const index: GitIndex = {
          version: 2,
          entries: [
            indexEntryOf('\uFFFD/x', id, Uint8Array.of(0xff, 0x2f, 0x78)),
            indexEntryOf('\uFFFD/y', id, Uint8Array.of(0xff, 0x2f, 0x79)),
          ],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'lossy dir', author });

        // Assert
        const head = await readObject(ctx, result.id);
        if (head.type !== 'commit') throw new Error('expected a commit');
        const rootEntries = await collectRootNames(ctx, head.data.tree);
        expect(rootEntries).toEqual(['ff']);
        expect((await committedLeafPathHex(ctx, result.id)).sort()).toEqual(['ff2f78', 'ff2f79']);
      });
    });
  });

  describe('Given an index holding distinct lossy siblings, as files and as directories', () => {
    describe('When commit', () => {
      it('Then every sibling reaches the tree under its own raw name', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('x'),
          id: '' as ObjectId,
        });
        const index: GitIndex = {
          version: 2,
          entries: [
            indexEntryOf('d/\uFFFD', id, Uint8Array.of(0x64, 0x2f, 0xff)),
            indexEntryOf('d/\uFFFD', id, Uint8Array.of(0x64, 0x2f, 0xfe)),
            indexEntryOf('\uFFFD/x', id, Uint8Array.of(0xff, 0x2f, 0x78)),
            indexEntryOf('\uFFFD/y', id, Uint8Array.of(0xfe, 0x2f, 0x79)),
          ],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'lossy siblings', author });

        // Assert
        expect((await committedLeafPathHex(ctx, result.id)).sort()).toEqual([
          '642ffe',
          '642fff',
          'fe2f79',
          'ff2f78',
        ]);
      });
    });
  });

  describe('Given an index holding a BOM-prefixed entry', () => {
    describe('When commit', () => {
      it('Then the BOM bytes name the tree directory', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('x'),
          id: '' as ObjectId,
        });
        const index: GitIndex = {
          version: 2,
          entries: [indexEntryOf('\uFEFFa/x', id)],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'bom', author });

        // Assert
        expect(await committedLeafPathHex(ctx, result.id)).toEqual(['efbbbf612f78']);
      });
    });
  });
});

describe('commit — valueless identity refusal', () => {
  describe('Given a config with a valueless user.name and/or user.email', () => {
    describe('When commit runs without an explicit author', () => {
      it.each([
        {
          label: 'valueless user.name, valued user.email',
          configText: '[user]\n\tname\n\temail = a@b.c\n',
          key: 'user.name',
          line: 2,
        },
        {
          label: 'valued user.name, valueless user.email',
          configText: '[user]\n\tname = Ada\n\temail\n',
          key: 'user.email',
          line: 3,
        },
        {
          label: 'both valueless, name earlier',
          configText: '[user]\n\tname\n\temail\n',
          key: 'user.name',
          line: 2,
        },
        {
          label: 'both valueless, email earlier (file-position order)',
          configText: '[user]\n\temail\n\tname\n',
          key: 'user.email',
          line: 2,
        },
      ])(
        'Then throws CONFIG_MISSING_VALUE with key $key at line $line ($label)',
        async ({ configText, key, line }) => {
          // Arrange
          const ctx = await seed();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, configText);
          __resetConfigCacheForTests();

          // Act
          let caught: unknown;
          try {
            await commit(ctx, { message: 'x' });
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          const data = (caught as TsgitError).data;
          expect(data.code).toBe('CONFIG_MISSING_VALUE');
          expect((data as { key: string }).key).toBe(key);
          expect((data as { line: number }).line).toBe(line);
          expect((data as { source: string }).source).toMatch(/\/config$/);
        },
      );
    });
  });

  describe('Given no [user] section (absent)', () => {
    describe('When commit without an explicit author', () => {
      it('Then throws AUTHOR_UNCONFIGURED and NOT CONFIG_MISSING_VALUE', async () => {
        // Arrange
        const ctx = await seed();

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'x' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('AUTHOR_UNCONFIGURED');
        expect(data.code).not.toBe('CONFIG_MISSING_VALUE');
      });
    });
  });

  describe('Given a config with valueless user.name and an explicit opts.author', () => {
    describe('When commit with an explicit author', () => {
      it('Then succeeds without refusing (guard is opts.author === undefined)', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[user]\n\tname\n');
        __resetConfigCacheForTests();

        // Act
        const result = await commit(ctx, { message: 'x', author });

        // Assert
        expect(result.id).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });
});

describe('commit — hooks', () => {
  const hookedCtx = (
    over: {
      readonly preCommit?: HookResult;
      readonly commitMsg?: HookResult;
      readonly commitMsgRewrite?: string;
    } = {},
  ): Context => {
    let ctx!: Context;
    const runner: HookRunner = {
      run: async (request) => {
        if (request.name === 'pre-commit' && over.preCommit !== undefined) return over.preCommit;
        if (request.name === 'commit-msg') {
          if (over.commitMsgRewrite !== undefined) {
            await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/COMMIT_EDITMSG`, over.commitMsgRewrite);
          }
          if (over.commitMsg !== undefined) return over.commitMsg;
        }
        return { kind: 'ran', exitCode: 0, stdout: '', stderr: '' };
      },
    };
    ctx = createMemoryContext({ hooks: runner });
    return ctx;
  };

  const seedHooked = async (ctx: Context): Promise<Context> => {
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    return ctx;
  };

  describe('Given a pre-commit hook that exits non-zero', () => {
    describe('When commit', () => {
      it('Then it throws HOOK_FAILED and writes no commit', async () => {
        // Arrange
        const ctx = await seedHooked(
          hookedCtx({ preCommit: { kind: 'ran', exitCode: 1, stdout: '', stderr: 'lint failed' } }),
        );

        // Act
        await expectError(() => commit(ctx, { message: 'first', author }), 'HOOK_FAILED');

        // Assert — aborted before the branch ref was created.
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/refs/heads/main`)).toBe(false);
      });
    });
  });

  describe('Given a pre-commit hook that leaves the index unmerged', () => {
    describe('When commit', () => {
      it('Then it refuses with MERGE_HAS_CONFLICTS and HEAD does not move', async () => {
        // Arrange
        let ctx!: Context;
        const runner: HookRunner = {
          run: async (request) => {
            if (request.name === 'pre-commit') {
              await seedIndex(ctx, [
                { path: 'a.txt', text: 'base', stage: 1 },
                { path: 'a.txt', text: 'ours', stage: 2 },
              ]);
            }
            return { kind: 'ran', exitCode: 0, stdout: '', stderr: '' };
          },
        };
        ctx = createMemoryContext({ hooks: runner });
        await seedHooked(ctx);
        const first = await commit(ctx, { message: 'first', author, noVerify: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'changed');
        await add(ctx, ['a.txt']);
        const sut = commit;

        // Act
        const error = await expectError(
          () => sut(ctx, { message: 'second', author }),
          'MERGE_HAS_CONFLICTS',
        );

        // Assert
        expect(error.data).toEqual({ code: 'MERGE_HAS_CONFLICTS', count: 1, paths: ['a.txt'] });
        const head = await getRefStore(ctx).resolveDirect('refs/heads/main' as RefName);
        expect(head).toEqual({ kind: 'direct', id: first.id });
      });
    });
  });

  describe('Given a staged change and a pre-commit hook that stages another file', () => {
    const seedStaged = async (onPreCommit: (ctx: Context) => Promise<void>): Promise<Context> => {
      let ctx!: Context;
      const runner: HookRunner = {
        run: async (request) => {
          if (request.name === 'pre-commit') await onPreCommit(ctx);
          return { kind: 'ran', exitCode: 0, stdout: '', stderr: '' };
        },
      };
      ctx = createMemoryContext({ hooks: runner });
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/x`, 'x');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/top`, 't');
      await add(ctx, ['a/x', 'top']);
      await commit(ctx, { message: 'first', author, noVerify: true });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/top`, 'changed');
      await add(ctx, ['top']);
      return ctx;
    };
    const stageHookFile = async (ctx: Context): Promise<void> => {
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a/hook`, 'hook');
      await add(ctx, ['a/hook']);
    };
    const rootEntryCountOf = async (ctx: Context): Promise<number | undefined> =>
      carriedCacheTreeOf((await readIndex(ctx)).extensions, ctx.hashConfig.digestLength)
        ?.entryCount;

    describe('When commit', () => {
      it('Then the index is the one the hook wrote and the commit tree holds the hook file', async () => {
        // Arrange
        const ctx = await seedStaged(stageHookFile);
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'second', author });

        // Assert
        expect(await rootEntryCountOf(ctx)).toBe(-1);
        expect(await committedLeafPathHex(ctx, result.id)).toContain(
          bytesToHex(new TextEncoder().encode('a/hook')),
        );
      });
    });

    describe('When commit and the hook reads the TREE', () => {
      it('Then the hook observes the already updated TREE', async () => {
        // Arrange
        let seenByHook: number | undefined;
        const ctx = await seedStaged(async (hookCtx) => {
          seenByHook = await rootEntryCountOf(hookCtx);
        });
        const sut = commit;

        // Act
        await sut(ctx, { message: 'second', author });

        // Assert
        expect(seenByHook).toBe(2);
      });
    });

    describe('When commit with noVerify', () => {
      it('Then the hook is not called and the tree comes from the first pass', async () => {
        // Arrange
        const ctx = await seedStaged(stageHookFile);
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'second', author, noVerify: true });

        // Assert
        expect(await committedLeafPathHex(ctx, result.id)).toEqual([
          bytesToHex(new TextEncoder().encode('a/x')),
          bytesToHex(new TextEncoder().encode('top')),
        ]);
        expect(await rootEntryCountOf(ctx)).toBe(2);
      });
    });
  });

  describe('Given a commit-msg hook that rewrites the message', () => {
    describe('When commit', () => {
      it('Then the commit uses the rewritten message', async () => {
        // Arrange
        const ctx = await seedHooked(hookedCtx({ commitMsgRewrite: 'rewritten subject' }));

        // Act
        const result = await commit(ctx, { message: 'original', author });

        // Assert
        const obj = await readObject(ctx, result.id);
        expect(obj.type).toBe('commit');
        if (obj.type === 'commit') {
          expect(obj.data.message).toBe('rewritten subject\n');
        }
      });
    });
  });

  describe('Given failing hooks but noVerify true', () => {
    describe('When commit', () => {
      it('Then it succeeds with hooks skipped', async () => {
        // Arrange
        const ctx = await seedHooked(
          hookedCtx({
            preCommit: { kind: 'ran', exitCode: 1, stdout: '', stderr: 'x' },
            commitMsg: { kind: 'ran', exitCode: 1, stdout: '', stderr: 'y' },
          }),
        );

        // Act
        const result = await commit(ctx, { message: 'first', author, noVerify: true });

        // Assert
        expect(result.id).toMatch(/^[0-9a-f]{40}$/);
      });
    });
  });

  describe('Given a commit-msg hook that empties the message and no allowEmptyMessage', () => {
    describe('When commit', () => {
      it('Then it throws EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange — the hook blanks COMMIT_EDITMSG; the re-sanitise must reject it.
        const ctx = await seedHooked(hookedCtx({ commitMsgRewrite: '   ' }));

        // Act & Assert
        await expectError(
          () => commit(ctx, { message: 'original', author }),
          'EMPTY_COMMIT_MESSAGE',
        );
      });
    });
  });

  describe('Given a normal commit', () => {
    describe('When commit fires prepare-commit-msg', () => {
      it('Then the message source argument is "message"', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);

        // Act
        await commit(ctx, { message: 'first', author });

        // Assert
        const prepare = runner.calls.find((c) => c.name === 'prepare-commit-msg');
        expect(prepare?.args[1]).toBe('message');
      });
    });
  });

  describe.each([
    ['a merge resolution given a message', 'resolve', ['MERGE_HEAD'], ['message']],
    ['a merge resolution drafted from MERGE_MSG', '', ['MERGE_HEAD', 'MERGE_MSG'], ['merge']],
    ['a squash drafted from SQUASH_MSG', '', ['SQUASH_MSG'], ['squash']],
    ['a squash given a message', 'squashed', ['SQUASH_MSG'], ['message']],
    ['a conflicted squash drafted from its messages', '', ['SQUASH_MSG', 'MERGE_MSG'], ['squash']],
    ['a stray MERGE_MSG drafted with no marker', '', ['MERGE_MSG'], ['merge']],
    ['a merge resolution with no MERGE_MSG', '', ['MERGE_HEAD'], ['merge']],
    [
      'a cherry-pick resolution with no MERGE_MSG',
      '',
      ['CHERRY_PICK_HEAD'],
      ['commit', 'CHERRY_PICK_HEAD'],
    ],
    [
      'a cherry-pick resolution drafted from MERGE_MSG',
      '',
      ['CHERRY_PICK_HEAD', 'MERGE_MSG'],
      ['merge'],
    ],
    ['a revert resolution with no MERGE_MSG', '', ['REVERT_HEAD'], []],
    ['no marker and no draft', '', [], []],
  ] as const)('Given %s', (_label, message, stateFiles, source) => {
    describe('When commit fires prepare-commit-msg', () => {
      it(`Then the arguments after the message path are [${source.join(', ')}]`, async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        const side = `${await sideCommit(ctx)}\n`;
        for (const file of stateFiles) {
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/${file}`,
            file.endsWith('_HEAD') ? side : 'draft\n',
          );
        }
        const sut = commit;

        // Act
        await sut(ctx, { message, author, allowEmpty: true, allowEmptyMessage: true });

        // Assert
        const prepares = runner.calls.filter((c) => c.name === 'prepare-commit-msg');
        expect(prepares.at(-1)?.args.slice(1)).toEqual(source);
      });
    });
  });

  describe('Given an unreadable SQUASH_MSG and a given message', () => {
    describe('When commit', () => {
      it('Then the draft is never read and the commit succeeds', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/SQUASH_MSG`, 'draft\n');
        const read = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path) => {
          if (path.endsWith('/SQUASH_MSG')) throw new Error('unreadable SQUASH_MSG');
          return read(path);
        });
        const sut = commit;

        // Act
        const result = await sut(ctx, { message: 'given', author });

        // Assert
        const created = await readObject(ctx, result.id);
        expect(created.type === 'commit' && created.data.message).toBe('given\n');
      });
    });
  });
});

describe('commit — signing', () => {
  // Signers (gpg, ssh-keygen) terminate their armor block with a trailing
  // newline; git's own header encoding treats that as the last line's
  // terminator, not as an extra blank continuation line, so the stored
  // gpgSignature is the armor with that one trailing newline stripped.
  const armor = () =>
    '-----BEGIN PGP SIGNATURE-----\n\nZmFrZXNpZw==\n-----END PGP SIGNATURE-----\n';
  const signedArmor = () => armor().slice(0, -1);

  const seedSigning = async (
    command?: ReturnType<typeof stubCommandRunner>,
    configText?: string,
  ): Promise<Context> => {
    const ctx = createMemoryContext(command !== undefined ? { command } : {});
    await init(ctx);
    if (configText !== undefined) {
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, configText);
    }
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    return ctx;
  };

  const branchRefPath = (ctx: Context): string => `${ctx.layout.gitDir}/refs/heads/main`;

  describe('Given opts.sign is true and the signer succeeds', () => {
    describe('When commit is called', () => {
      it('Then the commit object carries the returned armor as gpgSignature', async () => {
        // Arrange
        const runner = gpgSignerStub(armor());
        const ctx = await seedSigning(runner);

        // Act
        const result = await commit(ctx, { message: 'm', author, sign: true });

        // Assert
        const stored = await readObject(ctx, result.id);
        if (stored.type !== 'commit') throw new Error('expected a commit object');
        expect(stored.data.gpgSignature).toBe(signedArmor());
      });
    });
  });

  describe('Given the signer returns armor with no trailing newline', () => {
    describe('When commit stores the signature', () => {
      it('Then the armor is stored verbatim — the strip only fires on a real trailing newline', async () => {
        // Arrange — signedArmor() already ends at `-----` with no trailing newline.
        const runner = gpgSignerStub(signedArmor());
        const ctx = await seedSigning(runner);

        // Act
        const result = await commit(ctx, { message: 'm', author, sign: true });

        // Assert — the false branch keeps the armor's last byte; the endsWith('\n')
        // literal must not degrade to endsWith('') (always true → drops a real byte).
        const stored = await readObject(ctx, result.id);
        if (stored.type !== 'commit') throw new Error('expected a commit object');
        expect(stored.data.gpgSignature).toBe(signedArmor());
      });
    });
  });

  describe('Given opts.sign is true', () => {
    describe('When commit signs', () => {
      it('Then the signer receives the unsigned payload on stdin with no gpgsig header', async () => {
        // Arrange
        const runner = gpgSignerStub(armor());
        const ctx = await seedSigning(runner);

        // Act
        await commit(ctx, { message: 'payload check', author, sign: true });

        // Assert
        expect(runner.calls).toHaveLength(1);
        const stdin = new TextDecoder().decode(runner.calls[0]?.stdin);
        expect(stdin).toContain('payload check');
        expect(stdin).not.toContain('gpgsig');
      });
    });
  });

  describe('Given commit.gpgsign=true in config and opts.sign is undefined', () => {
    describe('When commit is called', () => {
      it('Then it signs — the config default applies', async () => {
        // Arrange
        const runner = gpgSignerStub(armor());
        const ctx = await seedSigning(runner, '[commit]\n\tgpgSign = true\n');

        // Act
        const result = await commit(ctx, { message: 'm', author });

        // Assert
        const stored = await readObject(ctx, result.id);
        if (stored.type !== 'commit') throw new Error('expected a commit object');
        expect(stored.data.gpgSignature).toBe(signedArmor());
      });
    });
  });

  describe('Given commit.gpgsign=true in config and opts.sign is explicitly false', () => {
    describe('When commit is called', () => {
      it('Then it does not sign — the explicit false overrides the config default', async () => {
        // Arrange
        const runner = gpgSignerStub(armor());
        const ctx = await seedSigning(runner, '[commit]\n\tgpgSign = true\n');

        // Act
        const result = await commit(ctx, { message: 'm', author, sign: false });

        // Assert
        expect(runner.calls).toHaveLength(0);
        const stored = await readObject(ctx, result.id);
        if (stored.type !== 'commit') throw new Error('expected a commit object');
        expect(stored.data.gpgSignature).toBeUndefined();
      });
    });
  });

  describe('Given opts.signKey overrides a configured user.signingKey', () => {
    describe('When commit signs', () => {
      it('Then the signer invocation uses the override key, not the configured one', async () => {
        // Arrange
        const runner = gpgSignerStub(armor());
        const ctx = await seedSigning(runner, '[user]\n\tsigningKey = DEFAULTKEY\n');

        // Act
        await commit(ctx, { message: 'm', author, sign: true, signKey: 'OVERRIDEKEY' });

        // Assert
        const invoked = runner.calls[0]?.args ?? [];
        expect(invoked).toContain('OVERRIDEKEY');
        expect(invoked).not.toContain('DEFAULTKEY');
      });
    });
  });

  describe('Given the signer exits non-zero', () => {
    describe('When commit is called with sign: true', () => {
      it('Then it throws SIGNING_FAILED with reason signer-failed and writes nothing', async () => {
        // Arrange
        const runner = stubCommandRunner({ exitCode: 1 });
        const ctx = await seedSigning(runner);

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'm', author, sign: true });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const error = caught as TsgitError;
        expect(error.data).toEqual({
          code: 'SIGNING_FAILED',
          reason: 'signer-failed',
          format: 'openpgp',
          output: '',
        });
        expect(await ctx.fs.exists(branchRefPath(ctx))).toBe(false);
      });
    });
  });

  describe('Given a context with no CommandRunner (off-node)', () => {
    describe('When commit is called with sign: true', () => {
      it('Then it throws SIGNING_FAILED with reason off-node and writes nothing', async () => {
        // Arrange
        const ctx = await seedSigning(undefined);

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'm', author, sign: true });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const error = caught as TsgitError;
        expect(error.data).toEqual({ code: 'SIGNING_FAILED', reason: 'off-node' });
        expect(await ctx.fs.exists(branchRefPath(ctx))).toBe(false);
      });
    });
  });

  describe('Given commit.gpgsign holds a value git refuses', () => {
    describe('When commit is called with opts.sign left undefined', () => {
      it('Then throws CONFIG_BAD_BOOLEAN_VALUE naming commit.gpgsign and writes nothing', async () => {
        // Arrange
        const ctx = await seedSigning(undefined, '[commit]\n\tgpgSign = maybe\n');

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'm', author });
        } catch (err) {
          caught = err;
        }

        // Assert — each field individually (mutation-resistant)
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as {
          code: string;
          key: string;
          value: string;
          source: string;
        };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('commit.gpgsign');
        expect(data.value).toBe('maybe');
        expect(data.source).toMatch(/\/config$/);
        expect(await ctx.fs.exists(branchRefPath(ctx))).toBe(false);
      });
    });

    describe('When commit is called with opts.sign explicitly false', () => {
      it('Then it still throws — git reads the config regardless of an explicit override', async () => {
        // Arrange
        const ctx = await seedSigning(undefined, '[commit]\n\tgpgSign = maybe\n');

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'm', author, sign: false });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
      });
    });

    describe('When commit is called with a malformed remote promisor beside it', () => {
      it('Then throws CONFIG_BAD_BOOLEAN_VALUE for remote.origin.promisor — commit loads promisor config up front', async () => {
        // Arrange — config lands AFTER seeding (add() also guards this key)
        const ctx = await seedSigning();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[remote "origin"]\n\tpromisor = maybe\n',
        );
        __resetConfigCacheForTests();

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'm', author });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; key: string };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('remote.origin.promisor');
      });
    });

    describe('When commit is called with nothing staged', () => {
      it('Then the boolean refusal precedes NOTHING_TO_COMMIT — git dies before the tree is built', async () => {
        // Arrange — no staged entry at all, only the malformed config.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[commit]\n\tgpgSign = maybe\n');

        // Act
        let caught: unknown;
        try {
          await commit(ctx, { message: 'm', author });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; key: string };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('commit.gpgsign');
      });
    });
  });

  describe('Given commit.gpgsign=yes (word form) in config and opts.sign is undefined', () => {
    describe('When commit is called', () => {
      it('Then it signs — the guard no-ops on an accepted value', async () => {
        // Arrange
        const runner = gpgSignerStub(armor());
        const ctx = await seedSigning(runner, '[commit]\n\tgpgSign = yes\n');

        // Act
        const result = await commit(ctx, { message: 'm', author });

        // Assert
        const stored = await readObject(ctx, result.id);
        if (stored.type !== 'commit') throw new Error('expected a commit object');
        expect(stored.data.gpgSignature).toBe(signedArmor());
      });
    });
  });

  afterEach(() => __resetConfigCacheForTests());
});

describe('commit — bounded subtree writes', () => {
  describe('Given staged files spread across more top-level directories than the ioBound limit', () => {
    describe('When commit runs', () => {
      it('Then sibling subtree writes peak at exactly the bound', async () => {
        // Arrange — an explicit ioBound distinct from cpuBound so a
        // bucket-swap regression (deriving the pool from the wrong bucket)
        // fails loudly. Each file sits in its own top-level directory, so
        // every one becomes a sibling subtree write fanning out together.
        const ioBound = 3;
        const width = ioBound + 4;
        const files: Record<string, string> = {};
        for (let i = 0; i < width; i++) files[`d${String(i).padStart(3, '0')}/f.txt`] = `c-${i}`;
        const base = await seed(files);
        const ctx: Context = { ...base, concurrency: { cpuBound: 1, ioBound } };
        let inFlight = 0;
        let maxInFlight = 0;
        const realWriteTree = writeTreeMod.writeTree;
        const spy = vi
          .spyOn(writeTreeMod, 'writeTree')
          .mockImplementation(async (spyCtx, entries) => {
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            await Promise.resolve();
            inFlight -= 1;
            return realWriteTree(spyCtx, entries);
          });

        // Act
        try {
          const result = await commit(ctx, { message: 'm', author });

          // Assert
          const stored = await readObject(ctx, result.id);
          expect(stored.type).toBe('commit');
          expect(maxInFlight).toBe(ioBound);
        } finally {
          spy.mockRestore();
        }
      });
    });
  });

  afterEach(() => __resetConfigCacheForTests());
});

describe('commit — HEAD through a chain of symbolic refs', () => {
  describe('Given HEAD -> refs/heads/s -> refs/heads/x', () => {
    describe('When commit runs', () => {
      it('Then x moves to the new commit and s stays symbolic', async () => {
        // Arrange
        const ctx = await seed();
        const first = await commit(ctx, { message: 'first', author });
        await getRefStore(ctx).applyRefUpdates([
          { kind: 'set', name: 'refs/heads/x' as RefName, id: first.id },
        ]);
        await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, 'refs/heads/x' as RefName);
        await writeSymbolicRef(ctx, 'HEAD' as RefName, 'refs/heads/s' as RefName);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);

        // Act
        const result = await commit(ctx, { message: 'second', author });

        // Assert
        const xValue = await getRefStore(ctx).resolveDirect('refs/heads/x' as RefName);
        expect(xValue).toEqual({ kind: 'direct', id: result.id });
        const sValue = await getRefStore(ctx).resolveDirect('refs/heads/s' as RefName);
        expect(sValue).toEqual({ kind: 'symbolic', target: 'refs/heads/x' });
        // main is untouched — HEAD names x through s, never main.
        const mainValue = await getRefStore(ctx).resolveDirect('refs/heads/main' as RefName);
        expect(mainValue).toEqual({ kind: 'direct', id: first.id });
        // The write is logged under x's own name AND under HEAD, both with
        // the same old/new ids — proving the coupled HEAD entry fires even
        // though HEAD reaches x through a walked link (s), not directly.
        // `first` was already committed through `main` before the symref
        // chain was rewired, so HEAD's log carries that entry too — the
        // assertion reads the LAST entry, the one this second commit made.
        const xLog = await readReflog(ctx, 'refs/heads/x' as RefName);
        expect(xLog).toHaveLength(1);
        expect(xLog[0]?.oldId).toBe(first.id);
        expect(xLog[0]?.newId).toBe(result.id);
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog).toHaveLength(2);
        expect(headLog[1]?.oldId).toBe(first.id);
        expect(headLog[1]?.newId).toBe(result.id);
      });
    });
  });

  afterEach(() => __resetConfigCacheForTests());
});

afterEach(() => __resetConfigCacheForTests());
