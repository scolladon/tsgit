import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import {
  type RebaseInstruction,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../../../src/application/commands/rebase.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { readCommitData } from '../../../../src/application/primitives/internal/read-commit-data.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import { rebaseTodoBackup } from '../../../../src/domain/rebase/index.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'Feat',
  email: 'feat@y',
  timestamp: 100,
  timezoneOffset: '+0200',
};

const setUser = (ctx: Context): Promise<void> =>
  ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('\n[user]\n\tname = Ada\n\temail = rb@x\n'));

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

const dropFile = async (ctx: Context, name: string): Promise<ObjectId> => {
  await rm(ctx, [name]);
  return (await commit(ctx, { message: `drop ${name}`, author: AUTHOR })).id;
};

/** main: base. other: ox adds x and w. withO: o1 adds y, o2 adds x (already on other), o3 adds z. HEAD on withO. */
const seedEmptyPick = async (
  extra: { readonly o4w?: boolean; readonly oq?: boolean; readonly o5rmz?: boolean } = {},
) => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'a', '1\n2\n3\n', 'base');
  await branchCreate(ctx, { name: 'other' });
  await branchCreate(ctx, { name: 'withO' });
  await checkout(ctx, { rev: 'other' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/w`, 'w\n');
  await add(ctx, ['w']);
  const otherTip = await writeAddCommit(ctx, 'x', 'x\n', 'ox');
  await checkout(ctx, { rev: 'withO' });
  const o1 = await writeAddCommit(ctx, 'y', 'y\n', 'o1');
  const oq = extra.oq ? await writeAddCommit(ctx, 'q', 'q\n', 'oq') : undefined;
  const oqGone = extra.oq ? await dropFile(ctx, 'q') : undefined;
  const o2 = await writeAddCommit(ctx, 'x', 'x\n', 'o2');
  const o3 = await writeAddCommit(ctx, 'z', 'z\n', 'o3');
  const o4w = extra.o4w ? await writeAddCommit(ctx, 'w', 'w\n', 'o4w') : undefined;
  const o5rmz = extra.o5rmz ? await dropFile(ctx, 'z') : undefined;
  return {
    ctx,
    o1,
    o2,
    o3,
    otherTip,
    o4w: o4w as ObjectId,
    o5rmz: o5rmz as ObjectId,
    oq: oq as ObjectId,
    oqGone: oqGone as ObjectId,
  };
};

describe('rebaseRun -i over a pick that became empty', () => {
  describe('Given o2 whose change other already carries, When rebased with pick o1, o2, o3', () => {
    it('Then it returns the empty result naming o2 with one pick remaining', async () => {
      // Arrange
      const { ctx, o1, o2, o3 } = await seedEmptyPick();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o2 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o2, remaining: 1 });
    });

    it('Then HEAD is detached at the replay of o1 and the branch still names o3', async () => {
      // Arrange
      const { ctx, o1, o2, o3 } = await seedEmptyPick();

      const sut = rebaseRun;

      // Act
      await sut(ctx, {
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

      const sut = rebaseRun;

      // Act
      await sut(ctx, {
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
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'reword', oid: o2, message: 'new o2' },
        ],
      });

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o2, remaining: 0 });
      expect(await readMerge(ctx, 'message')).toBe('o2\n');
      expect(await readMerge(ctx, 'done')).toMatch(new RegExp(`reword ${o2} # o2\\n$`));
    });
  });

  describe('Given o2 whose change other already carries, When o2 is edited', () => {
    it('Then it stops empty rather than stopped and writes no amend', async () => {
      // Arrange
      const { ctx, o1, o2 } = await seedEmptyPick();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'edit', oid: o2 },
        ],
      });

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o2, remaining: 0 });
      expect(await exists(ctx, 'rebase-merge/amend')).toBe(false);
    });
  });

  describe('Given o2 first in the todo, When rebased', () => {
    it('Then HEAD is the upstream tip and nothing is recorded as rewritten', async () => {
      // Arrange
      const { ctx, o2, o3, otherTip } = await seedEmptyPick();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o2 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o2, remaining: 1 });
      expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(otherTip);
      expect(await exists(ctx, 'rebase-merge/rewritten-list')).toBe(false);
    });
  });

  describe('Given a tree-equal commit that is empty by origin, When rebased', () => {
    it('Then it is committed, not stopped on', async () => {
      // Arrange
      const { ctx, o1, o3 } = await seedEmptyPick();
      const oe = (await commit(ctx, { message: 'oe', author: AUTHOR, allowEmpty: true })).id;
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o3 },
          { action: 'pick', oid: oe },
        ],
      });

      // Assert
      expect(result.kind).toBe('rebased');
    });
  });

  describe('Given a pick whose merge changes the tree, When rebased', () => {
    it('Then it is committed, not stopped on', async () => {
      // Arrange
      const { ctx, o1, o3 } = await seedEmptyPick();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: o1 },
          { action: 'pick', oid: o3 },
        ],
      });

      // Assert
      expect(result.kind).toBe('rebased');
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
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'main',
        interactive: [{ action: 'pick', oid: empty }],
      });

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(empty);
    });
  });

  describe.each(['squash', 'fixup'] as const)(
    'Given o2 that became empty, When %s follows pick o1',
    (action) => {
      it('Then it melds without a stop', async () => {
        // Arrange
        const { ctx, o1, o2 } = await seedEmptyPick();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action, oid: o2 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
      });
    },
  );
});

describe('a resumed all-pick rebase over a later pick that became empty', () => {
  const stopAtO2 = async () => {
    const seeded = await seedEmptyPick({ o4w: true });
    const { ctx, o1, o2, o3, o4w } = seeded;
    const first = await rebaseRun(ctx, {
      upstream: 'other',
      interactive: [
        { action: 'pick', oid: o1 },
        { action: 'pick', oid: o2 },
        { action: 'pick', oid: o3 },
        { action: 'pick', oid: o4w },
      ],
    });
    expect(first).toEqual({ kind: 'empty', commit: o2, remaining: 2 });
    return seeded;
  };

  describe('Given the stop at o2 and a later empty o4w, When continued', () => {
    it('Then it stops empty again naming o4w with nothing remaining', async () => {
      // Arrange
      const { ctx, o4w } = await stopAtO2();
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o4w, remaining: 0 });
      expect(await readGit(ctx, 'CHERRY_PICK_HEAD')).toBe(`${o4w}\n`);
      expect(await exists(ctx, 'rebase-merge/drop_redundant_commits')).toBe(false);
    });
  });

  describe('Given the stop at o2 and a later empty o4w, When skipped', () => {
    it('Then it stops empty again naming o4w with nothing remaining', async () => {
      // Arrange
      const { ctx, o4w } = await stopAtO2();
      const sut = rebaseSkip;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o4w, remaining: 0 });
    });
  });

  describe('Given an oq refused by an untracked q and followed by the empty o2, When q is removed and rebase continued', () => {
    it('Then removing q and continuing stops empty at o2', async () => {
      // Arrange
      const { ctx, o1, oq, oqGone, o2, o3 } = await seedEmptyPick({ oq: true });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/q`, 'occ\n');
      try {
        await rebaseRun(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action: 'pick', oid: oq },
            { action: 'pick', oid: oqGone },
            { action: 'pick', oid: o2 },
            { action: 'pick', oid: o3 },
          ],
        });
      } catch (error) {
        expect((error as { data: { code: string } }).data.code).toBe('WORKING_TREE_DIRTY');
      }
      await ctx.fs.rm(`${ctx.layout.workDir}/q`);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o2, remaining: 1 });
    });
  });
});

describe('a resumed flat rebase over a later pick that became empty', () => {
  describe('Given a flat rebase stopped on a conflict and a later empty pick, When continued', () => {
    it('Then the empty pick is dropped and the rebase finishes', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'a', '1\n2\n3\n', 'base');
      await branchCreate(ctx, { name: 'other' });
      await branchCreate(ctx, { name: 'withO' });
      await checkout(ctx, { rev: 'other' });
      await writeAddCommit(ctx, 'x', 'x\n', 'ox');
      await writeAddCommit(ctx, 'a', 'A\n2\n3\n', 'oa');
      await checkout(ctx, { rev: 'withO' });
      await writeAddCommit(ctx, 'a', 'C\n2\n3\n', 'oc');
      await writeAddCommit(ctx, 'x', 'x\n', 'o2');
      const stopped = await rebaseRun(ctx, { upstream: 'other' });
      expect(stopped.kind).toBe('conflict');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'R\n2\n3\n');
      await add(ctx, ['a']);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
    });
  });
});

/** HEAD on withO holding an originally empty `oe`, then `member`; `other` carries `x` and `w`. */
const seedEmptyBase = async (member: 'carried' | 'empty') => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'a', '1\n2\n3\n', 'base');
  await branchCreate(ctx, { name: 'other' });
  await branchCreate(ctx, { name: 'withO' });
  await checkout(ctx, { rev: 'other' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/w`, 'w\n');
  await add(ctx, ['w']);
  await writeAddCommit(ctx, 'x', 'x\n', 'ox');
  await checkout(ctx, { rev: 'withO' });
  const oe = (await commit(ctx, { message: 'oe', author: AUTHOR, allowEmpty: true })).id;
  const fx =
    member === 'carried'
      ? await writeAddCommit(ctx, 'x', 'x\n', 'fx')
      : (await commit(ctx, { message: 'oe2', author: AUTHOR, allowEmpty: true })).id;
  return { ctx, oe, fx };
};

describe('rebaseRun -i over a fixup or squash that empties its group', () => {
  const emptyingFixup = async (action: 'fixup' | 'squash' = 'fixup') => {
    const seeded = await seedEmptyPick({ o5rmz: true });
    const { o1, o3, o5rmz } = seeded;
    const options = {
      upstream: 'other',
      interactive: [
        { action: 'pick', oid: o1 },
        { action: 'pick', oid: o3 },
        { action, oid: o5rmz },
      ],
    } as const;
    return { ...seeded, options };
  };

  const stoppedOnFixup = async () => {
    const seeded = await emptyingFixup();
    await rebaseRun(seeded.ctx, seeded.options);
    return seeded;
  };

  describe('Given pick o1, pick o3, fixup o5rmz that undoes o3, When rebased', () => {
    it('Then it returns the empty result naming o5rmz with nothing remaining', async () => {
      // Arrange
      const { ctx, o5rmz, options } = await emptyingFixup();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, options);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o5rmz, remaining: 0 });
    });

    it('Then the stop state is the meld stop file set naming o5rmz, with no CHERRY_PICK_HEAD', async () => {
      // Arrange
      const { ctx, o3, o5rmz, options } = await emptyingFixup();
      const sut = rebaseRun;

      // Act
      await sut(ctx, options);

      // Assert
      const head = await resolveRef(ctx, 'HEAD' as RefName);
      const template = await readMerge(ctx, 'message-squash');
      expect(await readMerge(ctx, 'amend')).toBe(`${head}\n`);
      expect(await readMerge(ctx, 'current-fixups')).toBe(`fixup ${o5rmz}`);
      expect(await readMerge(ctx, 'message-fixup')).toBe('o3\n');
      expect(await readMerge(ctx, 'message')).toBe(template);
      expect(await readGit(ctx, 'MERGE_MSG')).toBe(template);
      expect(await readMerge(ctx, 'stopped-sha')).toBe(`${o5rmz}\n`);
      expect(await readGit(ctx, 'REBASE_HEAD')).toBe(`${o5rmz}\n`);
      expect(await exists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      expect(await exists(ctx, 'AUTO_MERGE')).toBe(true);
      expect(head).not.toBe(o3);
    });

    it('Then HEAD stays at the replay of o3 and the member change is staged', async () => {
      // Arrange
      const { ctx, options } = await emptyingFixup();
      const sut = rebaseRun;

      // Act
      await sut(ctx, options);

      // Assert
      expect((await reflogMessages(ctx, 'HEAD'))[0]).toBe('rebase (pick): o3');
      expect((await readIndex(ctx)).entries.map((e) => e.path)).not.toContain('z');
    });
  });

  describe('Given pick o1, pick o3, squash o5rmz that undoes o3, When rebased', () => {
    it('Then SQUASH_MSG holds the combined draft, as message-squash does', async () => {
      // Arrange
      const { ctx, options } = await emptyingFixup('squash');
      const sut = rebaseRun;

      // Act
      await sut(ctx, options);

      // Assert
      expect(await readGit(ctx, 'SQUASH_MSG')).toBe(await readMerge(ctx, 'message-squash'));
    });
  });

  describe('Given pick o1, pick o3, squash o5rmz that undoes o3, When rebased', () => {
    it('Then it stops empty with the squash template and no message-fixup', async () => {
      // Arrange
      const { ctx, o5rmz, options } = await emptyingFixup('squash');
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, options);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o5rmz, remaining: 0 });
      expect(await readMerge(ctx, 'message-squash')).toContain('This is the commit message #2:');
      expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${o5rmz}`);
      expect(await exists(ctx, 'rebase-merge/message-fixup')).toBe(false);
    });
  });

  describe('Given a fixup whose change other carries, on a kept originally empty base, When rebased', () => {
    it('Then it stops empty', async () => {
      // Arrange
      const { ctx, oe, fx } = await seedEmptyBase('carried');
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: oe },
          { action: 'fixup', oid: fx },
        ],
      });

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: fx, remaining: 0 });
    });
  });

  describe('Given a fixup of an originally empty commit on an originally empty base, When rebased', () => {
    it('Then it melds without a stop', async () => {
      // Arrange
      const { ctx, oe, fx } = await seedEmptyBase('empty');
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, {
        upstream: 'other',
        interactive: [
          { action: 'pick', oid: oe },
          { action: 'fixup', oid: fx },
        ],
      });

      // Assert
      expect(result.kind).toBe('rebased');
    });
  });

  describe('Given the stop over fixup o5rmz, When continued', () => {
    it('Then o3 is amended to its parent tree with its own message', async () => {
      // Arrange
      const { ctx } = await stoppedOnFixup();
      const stoppedHead = await resolveRef(ctx, 'HEAD' as RefName);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      const head = await resolveRef(ctx, 'HEAD' as RefName);
      const headData = await readCommitData(ctx, head);
      const parentData = await readCommitData(ctx, headData.parents[0] as ObjectId);
      expect(result.kind).toBe('rebased');
      expect(head).not.toBe(stoppedHead);
      expect(headData.tree).toBe(parentData.tree);
      expect(headData.message).toBe('o3\n');
    });
  });

  describe('Given the stop over fixup o5rmz, When skipped', () => {
    it('Then the replay of o3 is kept', async () => {
      // Arrange
      const { ctx } = await stoppedOnFixup();
      const stoppedHead = await resolveRef(ctx, 'HEAD' as RefName);
      const sut = rebaseSkip;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(stoppedHead);
    });
  });
});

describe('a resumed rebase whose group head is a root commit', () => {
  /** main: h0 adds a and f, c1 rewrites f, c2 removes a. unrelated: an unrelated root R holding only a. */
  const seedRootOnto = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    await setUser(ctx);
    await writeAddCommit(ctx, 'a', '1\n', 'h0');
    const h0 = await writeAddCommit(ctx, 'f', 'f0\n', 'h0f');
    const c1 = await writeAddCommit(ctx, 'f', 'f1\n', 'c1');
    const c2 = await dropFile(ctx, 'a');
    const blob = await writeObject(ctx, {
      type: 'blob',
      content: new TextEncoder().encode('1\n'),
      id: '' as ObjectId,
    });
    const tree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'a' as never, blob)]);
    const root = await createCommit(ctx, {
      tree,
      parents: [],
      author: AUTHOR,
      committer: AUTHOR,
      message: 'R\n',
      extraHeaders: [],
    });
    await updateRef(ctx, 'refs/heads/unrelated' as RefName, root, {
      reflogMessage: 'branch: seed',
    });
    return { ctx, h0, c1, c2, root };
  };

  describe('Given pick c1 skipped after its conflict and fixup c2 that removes the root commit tree, When the conflict is skipped', () => {
    it('Then it stops empty naming c2 with the removal staged', async () => {
      // Arrange
      const { ctx, h0, c1, c2, root } = await seedRootOnto();
      await rebaseRun(ctx, {
        upstream: h0,
        onto: 'unrelated',
        interactive: [
          { action: 'pick', oid: c1 },
          { action: 'fixup', oid: c2 },
        ],
      });
      const sut = rebaseSkip;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: c2, remaining: 0 });
      expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(root);
      expect((await readIndex(ctx)).entries).toHaveLength(0);
    });
  });
});

describe('a resumed rebase over the redundant-commit policy git wrote', () => {
  /** other: ox adds x and w, oa rewrites a. withO: oc rewrites a (conflicts), o2 adds x (empty on other), o3 adds z. */
  const stopOnConflict = async (
    interactive: boolean,
    {
      emptyLast = false,
      o2Action = 'pick',
      o3Squash = false,
      hooks,
    }: {
      emptyLast?: boolean;
      o2Action?: 'pick' | 'edit' | 'squash';
      o3Squash?: boolean;
      hooks?: MemoryHookRunner;
    } = {},
  ) => {
    const ctx = createMemoryContext(hooks === undefined ? {} : { hooks });
    await init(ctx);
    await setUser(ctx);
    await writeAddCommit(ctx, 'a', '1\n2\n3\n', 'base');
    await branchCreate(ctx, { name: 'other' });
    await branchCreate(ctx, { name: 'withO' });
    await checkout(ctx, { rev: 'other' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/w`, 'w\n');
    await add(ctx, ['w']);
    await writeAddCommit(ctx, 'x', 'x\n', 'ox');
    await writeAddCommit(ctx, 'a', 'A\n2\n3\n', 'oa');
    await checkout(ctx, { rev: 'withO' });
    const oc = await writeAddCommit(ctx, 'a', 'C\n2\n3\n', 'oc');
    const o2 = await writeAddCommit(ctx, 'x', 'x\n', 'o2');
    const o3 = await writeAddCommit(ctx, 'z', 'z\n', 'o3');
    // A reword line makes the todo interactive, so a resume runs the interactive loop.
    const reword = o3Squash
      ? ({ action: 'squash', oid: o3 } as const)
      : ({ action: 'reword', oid: o3, message: 'o3 reworded' } as const);
    const pickO2 = { action: o2Action, oid: o2 } as const;
    const todo = [
      { action: 'pick', oid: oc } as const,
      ...(emptyLast ? [reword, pickO2] : [pickO2, reword]),
    ];
    const stopped = await rebaseRun(ctx, {
      upstream: 'other',
      ...(interactive ? { interactive: todo } : {}),
    });
    expect(stopped.kind).toBe('conflict');
    return { ctx, oc, o2, o3 };
  };

  const writePolicy = async (ctx: Context, policy: 'drop' | 'keep'): Promise<void> => {
    const dir = `${ctx.layout.gitDir}/rebase-merge`;
    if (await ctx.fs.exists(`${dir}/drop_redundant_commits`)) {
      await ctx.fs.rm(`${dir}/drop_redundant_commits`);
    }
    await ctx.fs.writeUtf8(`${dir}/${policy}_redundant_commits`, '');
  };

  const resolveA = async (ctx: Context): Promise<void> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'R\n2\n3\n');
    await add(ctx, ['a']);
  };

  describe.each([
    { loop: 'flat', interactive: false },
    { loop: 'interactive', interactive: true },
  ])(
    'Given a $loop rebase git started with the keep policy, When continued over an empty pick',
    ({ interactive }) => {
      it('Then the empty pick is committed as an empty commit with its own message', async () => {
        // Arrange
        const { ctx } = await stopOnConflict(interactive);
        await writePolicy(ctx, 'keep');
        await resolveA(ctx);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const log = await reflogMessages(ctx, 'HEAD');
        expect(log).toContain('rebase (pick): o2');
        const tip = await readCommitData(
          ctx,
          (await resolveRef(ctx, 'HEAD' as RefName)) as ObjectId,
        );
        const kept = await readCommitData(ctx, tip.parents[0] as ObjectId);
        const before = await readCommitData(ctx, kept.parents[0] as ObjectId);
        expect(kept.message).toBe('o2\n');
        expect(kept.tree).toBe(before.tree);
      });
    },
  );

  describe.each([
    { loop: 'flat', interactive: false },
    { loop: 'interactive', interactive: true },
  ])(
    'Given a $loop rebase with both policy files, When continued over an empty pick',
    ({ interactive }) => {
      it('Then keep wins and the empty pick is committed', async () => {
        // Arrange
        const { ctx } = await stopOnConflict(interactive);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/keep_redundant_commits`, '');
        await resolveA(ctx);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await reflogMessages(ctx, 'HEAD')).toContain('rebase (pick): o2');
      });
    },
  );

  describe('Given an interactive rebase git started with the drop policy, When continued over an empty pick', () => {
    it('Then the empty pick is dropped and the rebase finishes', async () => {
      // Arrange
      const { ctx, o2, o3 } = await stopOnConflict(true);
      await writePolicy(ctx, 'drop');
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
      if (result.kind === 'rebased') {
        expect(result.commits.map((c) => c.source)).not.toContain(o2);
        expect(result.commits.map((c) => c.source)).toContain(o3);
      }
      expect(await reflogMessages(ctx, 'HEAD')).not.toContain('rebase (pick): o2');
    });
  });

  describe('Given an interactive rebase git started with the drop policy, When the conflict is skipped over an empty pick', () => {
    it('Then the empty pick is dropped and the rebase finishes', async () => {
      // Arrange
      const { ctx, o2 } = await stopOnConflict(true);
      await writePolicy(ctx, 'drop');
      const sut = rebaseSkip;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
      if (result.kind === 'rebased') {
        expect(result.commits.map((c) => c.source)).not.toContain(o2);
      }
    });
  });

  describe('Given an interactive rebase git started with the drop policy and the empty pick last, When continued', () => {
    it('Then the rebase finishes without AUTO_MERGE', async () => {
      // Arrange
      const { ctx } = await stopOnConflict(true, { emptyLast: true });
      await writePolicy(ctx, 'drop');
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await exists(ctx, 'AUTO_MERGE')).toBe(false);
    });
  });

  describe('Given an interactive rebase git started with the drop policy, When continued over an emptied edit line', () => {
    it('Then it drops the commit and stops for the edit with nothing to amend', async () => {
      // Arrange
      const { ctx, oc, o2 } = await stopOnConflict(true, { o2Action: 'edit' });
      await writePolicy(ctx, 'drop');
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual({ kind: 'stopped', commit: o2, remaining: 1 });
      expect(await readGit(ctx, 'rebase-merge/stopped-sha')).toBe(`${o2}\n`);
      expect(await exists(ctx, 'rebase-merge/amend')).toBe(false);
      const head = await resolveRef(ctx, 'HEAD' as RefName);
      expect(await readGit(ctx, 'rebase-merge/rewritten-list')).toBe(`${oc} ${head}\n`);
      expect(await exists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      expect(await exists(ctx, 'AUTO_MERGE')).toBe(false);
      expect(await reflogMessages(ctx, 'HEAD')).not.toContain('rebase (edit): o2');
    });
  });

  describe('Given an interactive rebase git started with the drop policy, When continued over an emptied last squash member', () => {
    it('Then the member is dropped: the group keeps its message and the member rewrites nothing', async () => {
      // Arrange
      const { ctx, o2, o3 } = await stopOnConflict(true, { emptyLast: true, o2Action: 'squash' });
      await writePolicy(ctx, 'drop');
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
      if (result.kind === 'rebased') {
        expect(result.commits.map((c) => c.source)).not.toContain(o2);
        expect(result.commits.map((c) => c.source)).toContain(o3);
      }
      const group = await readCommitData(
        ctx,
        (await resolveRef(ctx, 'HEAD' as RefName)) as ObjectId,
      );
      expect(group.message).toBe('o3\n');
      expect(await exists(ctx, 'AUTO_MERGE')).toBe(false);
    });
  });

  describe('Given an interactive rebase git started with the drop policy, When continued over an emptied member that ends a group opened before the stop', () => {
    it('Then post-rewrite maps the group base to the group commit and leaves the member out', async () => {
      // Arrange
      const hooks = new MemoryHookRunner();
      const { ctx, oc, o3 } = await stopOnConflict(true, { o2Action: 'squash', hooks });
      await writePolicy(ctx, 'drop');
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      await sut(ctx);

      // Assert
      const rewrites = hooks.calls.filter(
        (call) => call.name === 'post-rewrite' && call.args[0] === 'rebase',
      );
      expect(
        rewrites.map((call) => call.stdin.split('\n').map((row) => row.split(' ')[0])),
      ).toEqual([[oc, o3, '']]);
    });
  });

  describe('Given an interactive rebase git started with the drop policy, When continued over an emptied squash member a later squash follows', () => {
    it('Then the group commit still carries the dropped member message, as git does', async () => {
      // Arrange
      const { ctx } = await stopOnConflict(true, { o2Action: 'squash', o3Squash: true });
      await writePolicy(ctx, 'drop');
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.kind).toBe('rebased');
      const group = await readCommitData(
        ctx,
        (await resolveRef(ctx, 'HEAD' as RefName)) as ObjectId,
      );
      expect(group.message).toBe('oc\n\no2\n\no3\n');
    });
  });

  describe('Given a tsgit interactive start, When continued over an empty pick', () => {
    it('Then it still stops on the empty pick', async () => {
      // Arrange
      const { ctx, o2 } = await stopOnConflict(true);
      await resolveA(ctx);
      const sut = rebaseContinue;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual({ kind: 'empty', commit: o2, remaining: 1 });
    });
  });
});

describe('rebaseRun -i todo backup', () => {
  /** seedEmptyPick plus, on request, an oq on other with a patch-identical oqTwin on withO, or the conflicting oa / oc pair. */
  const seedDefaultTodo = async (
    extra: 'oqTwin' | 'conflict' | 'plain' = 'plain',
    options: { readonly oe?: boolean } = {},
  ) => {
    const seed = await seedEmptyPick();
    const { ctx } = seed;
    const oe = options.oe
      ? (await commit(ctx, { message: 'oe', author: AUTHOR, allowEmpty: true })).id
      : undefined;
    if (extra === 'plain') return { ...seed, oe, oqTwin: undefined, oc: undefined };
    await checkout(ctx, { rev: 'other' });
    const otherTip =
      extra === 'oqTwin'
        ? await writeAddCommit(ctx, 'q', 'q\n', 'oq')
        : await writeAddCommit(ctx, 'a', 'U\n2\n3\n', 'oa');
    await checkout(ctx, { rev: 'withO' });
    const oqTwin = extra === 'oqTwin' ? await writeAddCommit(ctx, 'q', 'q\n', 'oqTwin') : undefined;
    const oc = extra === 'conflict' ? await writeAddCommit(ctx, 'a', 'W\n2\n3\n', 'oc') : undefined;
    return { ...seed, otherTip, oe, oqTwin, oc };
  };

  const backupOf = async (
    ctx: Context,
    otherTip: ObjectId,
    picks: ReadonlyArray<readonly [ObjectId, string]>,
  ): Promise<string> =>
    rebaseTodoBackup(
      picks.map(([oid, subject]) => ({ action: 'pick', oid, subject })),
      {
        shortUpstream: otherTip.slice(0, 7),
        shortOrigHead: (await resolveRef(ctx, 'refs/heads/withO' as RefName)).slice(0, 7),
        shortOnto: otherTip.slice(0, 7),
      },
    );

  const backupRows: ReadonlyArray<{
    readonly title: string;
    readonly lines: (o: Record<'o1' | 'o2' | 'o3', ObjectId>) => ReadonlyArray<RebaseInstruction>;
  }> = [
    {
      title: 'reword o2 over the empty stop',
      lines: (o: Record<'o1' | 'o2' | 'o3', ObjectId>) => [
        { action: 'pick', oid: o.o1 },
        { action: 'reword', oid: o.o2, message: 'o2' },
        { action: 'pick', oid: o.o3 },
      ],
    },
    {
      title: 'edit o2 over the empty stop',
      lines: (o: Record<'o1' | 'o2' | 'o3', ObjectId>) => [
        { action: 'pick', oid: o.o1 },
        { action: 'edit', oid: o.o2 },
        { action: 'pick', oid: o.o3 },
      ],
    },
    {
      title: 'drop o1 first, stopping empty at o2',
      lines: (o: Record<'o1' | 'o2' | 'o3', ObjectId>) => [
        { action: 'drop', oid: o.o1 },
        { action: 'pick', oid: o.o2 },
        { action: 'pick', oid: o.o3 },
      ],
    },
    {
      title: 'edit o1, stopping at the edit',
      lines: (o: Record<'o1' | 'o2' | 'o3', ObjectId>) => [
        { action: 'edit', oid: o.o1 },
        { action: 'pick', oid: o.o2 },
        { action: 'pick', oid: o.o3 },
      ],
    },
    {
      title: 'the reorder o2, o3, o1',
      lines: (o: Record<'o1' | 'o2' | 'o3', ObjectId>) => [
        { action: 'pick', oid: o.o2 },
        { action: 'pick', oid: o.o3 },
        { action: 'pick', oid: o.o1 },
      ],
    },
  ];

  describe.each(backupRows)('Given S and $title', ({ lines }) => {
    describe('When the run stops', () => {
      it('Then the backup is the three default picks, whatever the lines', async () => {
        // Arrange
        const { ctx, o1, o2, o3, otherTip } = await seedEmptyPick();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'other', interactive: lines({ o1, o2, o3 }) });

        // Assert
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toBe(
          await backupOf(ctx, otherTip, [
            [o1, 'o1'],
            [o2, 'o2'],
            [o3, 'o3'],
          ]),
        );
      });
    });
  });

  describe.each([
    {
      title: 'a squash meld conflict stop',
      last: (oc: ObjectId) => ({ action: 'squash', oid: oc }) as const,
    },
    {
      title: 'a plain conflict stop',
      last: (oc: ObjectId) => ({ action: 'pick', oid: oc }) as const,
    },
  ])('Given the conflict pair and $title', ({ last }) => {
    describe('When pick o1, drop o2, pick o3 and the last line run', () => {
      it('Then the backup is the four default picks', async () => {
        // Arrange
        const { ctx, o1, o2, o3, oc, otherTip } = await seedDefaultTodo('conflict');
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action: 'drop', oid: o2 },
            { action: 'pick', oid: o3 },
            last(oc as ObjectId),
          ],
        });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toBe(
          await backupOf(ctx, otherTip, [
            [o1, 'o1'],
            [o2, 'o2'],
            [o3, 'o3'],
            [oc as ObjectId, 'oc'],
          ]),
        );
      });
    });
  });

  describe('Given edit o1, pick o3, pick oqTwin whose patch other carries as oq', () => {
    describe('When the run stops at the edit', () => {
      it('Then the backup is the three default picks, oqTwin absent', async () => {
        // Arrange
        const { ctx, o1, o2, o3, oqTwin, otherTip } = await seedDefaultTodo('oqTwin');
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'edit', oid: o1 },
            { action: 'pick', oid: o3 },
            { action: 'pick', oid: oqTwin as ObjectId },
          ],
        });

        // Assert
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toBe(
          await backupOf(ctx, otherTip, [
            [o1, 'o1'],
            [o2, 'o2'],
            [o3, 'o3'],
          ]),
        );
      });
    });
  });

  describe('Given addF refused by an untracked f and removeF after o3', () => {
    describe('When reword o1, drop o2, pick o3, pick addF, pick removeF run', () => {
      it('Then the refusal leaves the five default picks as the backup', async () => {
        // Arrange
        const { ctx, o1, o2, o3, otherTip } = await seedEmptyPick();
        const addF = await writeAddCommit(ctx, 'f', 'f\n', 'addF');
        const removeF = await dropFile(ctx, 'f');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'untracked\n');
        const sut = rebaseRun;

        // Act
        const attempt = sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'reword', oid: o1, message: 'o1' },
            { action: 'drop', oid: o2 },
            { action: 'pick', oid: o3 },
            { action: 'pick', oid: addF },
            { action: 'pick', oid: removeF },
          ],
        });

        // Assert
        await expect(attempt).rejects.toMatchObject({ data: { code: 'WORKING_TREE_DIRTY' } });
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toBe(
          await backupOf(ctx, otherTip, [
            [o1, 'o1'],
            [o2, 'o2'],
            [o3, 'o3'],
            [addF, 'addF'],
            [removeF, 'drop f'],
          ]),
        );
      });
    });
  });

  describe('Given oe empty by origin and a conflict after it', () => {
    describe('When rebased flat onto other', () => {
      it('Then done and the backup carry the mark on the oe line', async () => {
        // Arrange
        const { ctx, oe } = await seedDefaultTodo('conflict', { oe: true });
        const marked = `pick ${oe} # oe # empty\n`;
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'other' });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await readMerge(ctx, 'done')).toContain(marked);
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toContain(marked);
      });
    });

    describe('When rebased with --rebase-merges onto other', () => {
      it('Then done and the backup carry the mark on the oe pick and none on a label', async () => {
        // Arrange
        const { ctx, oe } = await seedDefaultTodo('conflict', { oe: true });
        const marked = `pick ${oe} # oe # empty\n`;
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'other', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await readMerge(ctx, 'done')).toContain(marked);
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toContain(marked);
        expect(await readMerge(ctx, 'done')).toContain('label onto\n');
      });
    });
  });

  describe('Given edit o1 and oe later in the todo', () => {
    describe('When the run stops at the edit', () => {
      it('Then the backup and the live todo both carry the mark on oe', async () => {
        // Arrange
        const { ctx, o1, o2, o3, oe } = await seedDefaultTodo('plain', { oe: true });
        const marked = `pick ${oe} # oe # empty\n`;
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'edit', oid: o1 },
            { action: 'pick', oid: o2 },
            { action: 'pick', oid: o3 },
            { action: 'pick', oid: oe as ObjectId },
          ],
        });

        // Assert
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toContain(marked);
        expect(await readMerge(ctx, 'git-rebase-todo')).toContain(marked);
      });
    });
  });

  describe('Given the stop at edit o1 with oe later in the todo', () => {
    describe('When continued to the empty stop at o2', () => {
      it('Then the live todo line of oe carries the mark exactly once', async () => {
        // Arrange
        const { ctx, o1, o2, o3, oe } = await seedDefaultTodo('plain', { oe: true });
        await rebaseRun(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'edit', oid: o1 },
            { action: 'pick', oid: o2 },
            { action: 'pick', oid: o3 },
            { action: 'pick', oid: oe as ObjectId },
          ],
        });
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('empty');
        expect(await readMerge(ctx, 'git-rebase-todo')).toContain(`pick ${oe} # oe # empty\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).not.toContain('# empty # empty');
      });
    });
  });

  describe('Given addF refused by an untracked f with oe in the default todo', () => {
    describe('When pick o1, drop o2, pick o3, pick oe, pick addF run', () => {
      it('Then the rescheduled backup carries the mark on oe', async () => {
        // Arrange
        const { ctx, o1, o2, o3, oe } = await seedDefaultTodo('plain', { oe: true });
        const addF = await writeAddCommit(ctx, 'f', 'f\n', 'addF');
        await dropFile(ctx, 'f');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'untracked\n');
        const sut = rebaseRun;

        // Act
        const attempt = sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action: 'drop', oid: o2 },
            { action: 'pick', oid: o3 },
            { action: 'pick', oid: oe as ObjectId },
            { action: 'pick', oid: addF },
          ],
        });

        // Assert
        await expect(attempt).rejects.toMatchObject({ data: { code: 'WORKING_TREE_DIRTY' } });
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toContain(
          `pick ${oe} # oe # empty\n`,
        );
      });

      it('Then done carries the mark on the executed oe line', async () => {
        // Arrange
        const { ctx, o1, o2, o3, oe } = await seedDefaultTodo('plain', { oe: true });
        const addF = await writeAddCommit(ctx, 'f', 'f\n', 'addF');
        await dropFile(ctx, 'f');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'untracked\n');
        const sut = rebaseRun;

        // Act
        const attempt = sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action: 'drop', oid: o2 },
            { action: 'pick', oid: o3 },
            { action: 'pick', oid: oe as ObjectId },
            { action: 'pick', oid: addF },
          ],
        });

        // Assert
        await expect(attempt).rejects.toMatchObject({ data: { code: 'WORKING_TREE_DIRTY' } });
        expect(await readMerge(ctx, 'done')).toContain(`pick ${oe} # oe # empty\n`);
      });
    });
  });

  describe('Given an interactive run that never stops', () => {
    describe('When it completes', () => {
      it('Then no rebase-merge directory exists', async () => {
        // Arrange
        const { ctx, o1, o3 } = await seedEmptyPick();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'other',
          interactive: [
            { action: 'pick', oid: o1 },
            { action: 'pick', oid: o3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await exists(ctx, 'rebase-merge')).toBe(false);
      });
    });
  });
});

describe('rebaseRun -i over a repository missing an upstream-only tree', () => {
  describe('Given an upstream commit whose tree is gone, When an interactive start builds its default todo', () => {
    it('Then it refuses with the missing object and leaves HEAD, the branch and the state untouched', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'a', '1\n', 'base');
      await branchCreate(ctx, { name: 'topic' });
      await branchCreate(ctx, { name: 'main2' });
      await checkout(ctx, { rev: 'topic' });
      const h1 = await writeAddCommit(ctx, 'h1', 'h1\n', 'h1');
      const h2 = await writeAddCommit(ctx, 'h2', 'h2\n', 'h2');
      await checkout(ctx, { rev: 'main2' });
      const u1 = await writeAddCommit(ctx, 'u1', 'u1\n', 'u1');
      await writeAddCommit(ctx, 'u2', 'u2\n', 'u2');
      await checkout(ctx, { rev: 'topic' });
      const u1Tree = (await readCommitData(ctx, u1)).tree;
      await ctx.fs.rm(`${ctx.layout.gitDir}/objects/${u1Tree.slice(0, 2)}/${u1Tree.slice(2)}`);
      const headBefore = await readGit(ctx, 'HEAD');
      const sut = rebaseRun;

      // Act
      const failure = await sut(ctx, {
        upstream: 'main2',
        interactive: [
          { action: 'edit', oid: h1 },
          { action: 'pick', oid: h2 },
        ],
      }).then(
        () => undefined,
        (error: unknown) => error as { readonly data: unknown },
      );

      // Assert
      expect(failure?.data).toEqual({ code: 'OBJECT_NOT_FOUND', id: u1Tree });
      expect(await readGit(ctx, 'HEAD')).toBe(headBefore);
      expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(h2);
      expect(await exists(ctx, 'ORIG_HEAD')).toBe(false);
      expect(await exists(ctx, 'rebase-merge')).toBe(false);
    });
  });
});
