import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate, branchDelete } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import {
  rebaseAbort,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../../../src/application/commands/rebase.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { HookName } from '../../../../src/domain/hooks/hook-name.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { CommitData, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { type HookScript, type ScriptedHookCall, scriptedHookRunner } from './fixtures.js';

const AUTHOR = { name: 'Feat', email: 'feat@y', timestamp: 100, timezoneOffset: '+0000' };

const commitFile = async (ctx: Context, name: string, body = `${name}\n`): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, body);
  await add(ctx, [name]);
  return (await commit(ctx, { message: name, author: AUTHOR })).id;
};

const readCommit = async (ctx: Context, id: ObjectId): Promise<CommitData> => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('not a commit');
  return obj.data;
};

const headReflog = async (ctx: Context, count: number): Promise<ReadonlyArray<string>> =>
  (await readReflog(ctx, 'HEAD' as RefName))
    .map((e) => e.message)
    .reverse()
    .slice(0, count);

const rewrittenRefs = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await getRefStore(ctx).listRefs('refs/rewritten/' as RefName)).map((ref) => ref.name);

const gitFile = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/${name}`);

/**
 * topic: base ── c1 ── c2 ── M ── c3, side s1 forked from c1 and merged by M;
 * main advances with u1 unless `advanceMain` is false.
 */
const seed = async (
  opts: { advanceMain?: boolean; upstreamFile?: string; ctx?: Context } = {},
): Promise<{ ctx: Context }> => {
  const ctx = opts.ctx ?? createMemoryContext();
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
  );
  await commitFile(ctx, 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await commitFile(ctx, 'c1');
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await commitFile(ctx, 'y');
  await checkout(ctx, { rev: 'topic' });
  await commitFile(ctx, 'c2');
  await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
  await commitFile(ctx, 'c3');
  if (opts.advanceMain !== false) {
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, opts.upstreamFile ?? 'u1');
    await checkout(ctx, { rev: 'topic' });
  }
  return { ctx };
};

describe('rebaseRun with rebaseMerges', () => {
  describe('Given interactive instructions, When rebased with rebaseMerges', () => {
    it('Then it refuses, as the instructions cannot carry merges', async () => {
      // Arrange
      const { ctx } = await seed();
      const sut = rebaseRun;
      let caught: TsgitError | undefined;

      // Act
      try {
        await sut(ctx, { upstream: 'main', rebaseMerges: true, interactive: [] });
      } catch (err) {
        caught = err as TsgitError;
      }

      // Assert
      expect(caught?.data).toEqual({
        code: 'INVALID_OPTION',
        option: 'rebaseMerges',
        reason: 'interactive instructions cannot carry merges',
      });
    });
  });

  describe('Given a topic that merged a side branch, When rebased onto an advanced main', () => {
    it('Then the merge is recreated over the rebased side and topic commits', async () => {
      // Arrange
      const { ctx } = await seed();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

      // Assert
      expect(result.kind).toBe('rebased');
      const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
      const merge = await readCommit(ctx, tip.parents[0]!);
      expect(merge.parents).toHaveLength(2);
      expect(merge.message).toBe("Merge branch 'side' into topic\n");
      expect(await headReflog(ctx, 8)).toEqual([
        'rebase (finish): returning to refs/heads/topic',
        'rebase (pick): c3',
        "rebase (merge): Merge branch 'side' into topic",
        'rebase (pick): c2',
        "rebase (reset): 'branch-point'",
        'rebase (pick): y',
        'rebase (pick): c1',
        'rebase (start): checkout main',
      ]);
      expect(await rewrittenRefs(ctx)).toEqual([]);
    });
  });

  describe('Given main already carries the merged side commit, When rebased with rebaseMerges', () => {
    it('Then the merge has nothing left to merge and is dropped', async () => {
      // Arrange
      const { ctx } = await seed({ upstreamFile: 'y' });
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

      // Assert
      expect(result.kind).toBe('rebased');
      const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
      expect((await readCommit(ctx, tip.parents[0]!)).message).toBe('c2\n');
      expect(await headReflog(ctx, 3)).toEqual([
        'rebase (finish): returning to refs/heads/topic',
        'rebase (pick): c3',
        'rebase (pick): c2',
      ]);
    });
  });

  describe('Given main already carries the merged side commit, When rebased with rebaseMerges and the pick after it commits', () => {
    it('Then no merge message of the dropped merge is left behind', async () => {
      // Arrange
      const { ctx } = await seed({ upstreamFile: 'y' });
      const sut = rebaseRun;

      // Act
      await sut(ctx, { upstream: 'main', rebaseMerges: true });

      // Assert
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
    });
  });

  describe('Given main already carries the merged side commit, When rebased with rebaseMerges and the result is read', () => {
    it('Then the dropped merge is not reported as a rebased commit', async () => {
      // Arrange
      const { ctx } = await seed({ upstreamFile: 'y' });
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

      // Assert
      const messages = await Promise.all(
        (result.kind === 'rebased' ? result.commits : []).map(
          async ({ created }) => (await readCommit(ctx, created)).message,
        ),
      );
      expect(messages).toEqual(['c1\n', 'c2\n', 'c3\n']);
    });
  });

  describe('Given a topic with a merge already on main, When rebased with rebaseMerges', () => {
    it('Then every instruction fast-forwards and the branch keeps its commits', async () => {
      // Arrange
      const { ctx } = await seed({ advanceMain: false });
      const before = await resolveRef(ctx, 'refs/heads/topic' as RefName);
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', rebaseMerges: 'no-rebase-cousins' });

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(before);
      expect(await headReflog(ctx, 7)).toEqual([
        'rebase (finish): returning to refs/heads/topic',
        'rebase: fast-forward',
        'rebase: fast-forward',
        'rebase: fast-forward',
        "rebase (reset): 'branch-point'",
        'rebase: fast-forward',
        'rebase: fast-forward',
      ]);
    });
  });

  describe.each([
    [
      true,
      [
        'rebase (finish): returning to refs/heads/topic',
        "rebase (merge): Merge branch 'side' into topic",
        'rebase: fast-forward',
        "rebase (reset): '<abbrev>'",
        'rebase (pick): s1',
        'rebase (start): checkout main',
      ],
    ],
    [
      'no-rebase-cousins',
      [
        'rebase (finish): returning to refs/heads/topic',
        "rebase (merge): Merge branch 'side' into topic",
        'rebase: fast-forward',
        "rebase (reset): '<abbrev>'",
        'rebase (pick): s1',
        'rebase (start): checkout main',
      ],
    ],
    [
      'rebase-cousins',
      [
        'rebase (finish): returning to refs/heads/topic',
        "rebase (merge): Merge branch 'side' into topic",
        'rebase (pick): c1',
        "rebase (reset): 'onto'",
        'rebase (pick): s1',
        'rebase (start): checkout main',
      ],
    ],
  ] as const)(
    'Given a merged side branch rooted outside the range, When rebased with rebaseMerges %s',
    (mode, reflog) => {
      it('Then the cousin lands where git puts it', async () => {
        // Arrange
        const ctx = await cousinSeed();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', rebaseMerges: mode });

        // Assert
        const messages = (await headReflog(ctx, reflog.length)).map((message) =>
          message.replace(/'[0-9a-f]{7}'/, "'<abbrev>'"),
        );
        expect(messages).toEqual(reflog);
      });
    },
  );

  describe('Given a topic commit that starts empty, When rebased with rebaseMerges', () => {
    it('Then the replay keeps it as an empty commit over the rebased parent', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.append(
        `${ctx.layout.gitDir}/config`,
        encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
      );
      await commitFile(ctx, 'base');
      await branchCreate(ctx, { name: 'topic' });
      await checkout(ctx, { rev: 'topic' });
      await commitFile(ctx, 't1');
      await commit(ctx, { message: 'empty', author: AUTHOR, allowEmpty: true });
      await checkout(ctx, { rev: 'main' });
      await commitFile(ctx, 'u1');
      await checkout(ctx, { rev: 'topic' });
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

      // Assert
      expect(result.kind).toBe('rebased');
      const kept = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
      const parent = await readCommit(ctx, kept.parents[0]!);
      expect(kept.message).toBe('empty\n');
      expect(kept.tree).toBe(parent.tree);
      expect(parent.message).toBe('t1\n');
    });
  });

  describe('Given the recreated merge conflicts', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then it stops on the merge with git-shaped state', async () => {
        // Arrange
        const { ctx, merge } = await conflictingSeed();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result).toMatchObject({ kind: 'conflict', commit: merge, remaining: 1 });
        expect(await gitFile(ctx, 'MERGE_MODE')).toBe('no-ff');
        expect(await gitFile(ctx, 'MERGE_HEAD')).toBe(
          await resolveRef(ctx, 'refs/rewritten/side' as RefName),
        );
        expect(await gitFile(ctx, 'MERGE_MSG')).toBe("Merge branch 'side' into topic\n");
        expect(await gitFile(ctx, 'rebase-merge/refs-to-delete')).toBe(
          'refs/rewritten/onto\nrefs/rewritten/branch-point\nrefs/rewritten/side\n',
        );
        expect(await gitFile(ctx, 'rebase-merge/patch')).toBe('');
      });
    });

    describe('When rebased with rebaseMerges and stopped on the merge', () => {
      it("Then the message is the merge's own and its rewrite to HEAD is recorded", async () => {
        // Arrange
        const { ctx, merge } = await conflictingSeed();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await gitFile(ctx, 'rebase-merge/message')).toBe("Merge branch 'side' into topic\n");
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)).toBe(`${merge} ${head}`);
      });
    });

    describe('When the conflict is resolved and the rebase continued', () => {
      it('Then the resolution commits as the two-parent merge and the labels go', async () => {
        // Arrange
        const { ctx } = await conflictingSeed();
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y`, 'st\n');
        await add(ctx, ['y']);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const merge = await readCommit(ctx, tip.parents[0]!);
        expect(merge.parents).toHaveLength(2);
        expect(merge.author).toEqual(AUTHOR);
        expect((await headReflog(ctx, 3))[2]).toBe(
          "rebase (continue): Merge branch 'side' into topic",
        );
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await rewrittenRefs(ctx)).toEqual([]);
      });
    });

    describe('When the conflict is resolved with every commit hook wired and the rebase continued', () => {
      it('Then the merge commit fires prepare-commit-msg with the merge message then post-commit', async () => {
        // Arrange
        let ctx!: Context;
        const { runner, log } = scriptedHookRunner(() => ctx);
        ctx = createMemoryContext({ hooks: runner });
        await conflictingSeed(ctx);
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y`, 'st\n');
        await add(ctx, ['y']);
        log.length = 0;
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const commitHooks = log.filter(({ name }) => name !== 'post-rewrite');
        expect(commitHooks.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          {
            name: 'prepare-commit-msg',
            args: [`${ctx.layout.gitDir}/COMMIT_EDITMSG`, 'message'],
            file: "Merge branch 'side' into topic\n",
          },
          { name: 'post-commit', args: [], file: undefined },
          ...pickPair(ctx, 'c3\n'),
        ]);
      });
    });

    describe('When the conflict is resolved to the tree HEAD already holds and the rebase continued', () => {
      it('Then no merge commit is made, as git commits nothing for an index equal to HEAD', async () => {
        // Arrange
        const { ctx } = await conflictingSeed();
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y`, 't\n');
        await add(ctx, ['y']);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const beneath = await readCommit(ctx, tip.parents[0]!);
        expect({
          tip: tip.message,
          beneath: beneath.message,
          parents: beneath.parents.length,
        }).toEqual({
          tip: 'c3\n',
          beneath: 'y\n',
          parents: 1,
        });
        const left = (await ctx.fs.readdir(ctx.layout.gitDir)).map((entry) => entry.name);
        expect(left.filter((name) => /^(MERGE|AUTO)/.test(name)).sort()).toEqual([
          'AUTO_MERGE',
          'MERGE_MODE',
        ]);
        expect(await headReflog(ctx, 3)).toEqual([
          'rebase (finish): returning to refs/heads/topic',
          'rebase (pick): c3',
          'rebase (pick): y',
        ]);
      });
    });

    describe('When the merge is skipped', () => {
      it('Then the rebase finishes without it', async () => {
        // Arrange
        const { ctx } = await conflictingSeed();
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        const sut = rebaseSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        expect((await readCommit(ctx, tip.parents[0]!)).parents).toHaveLength(1);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });

    describe('When the rebase is aborted', () => {
      it('Then the labels are deleted', async () => {
        // Arrange
        const { ctx } = await conflictingSeed();
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        const sut = rebaseAbort;

        // Act
        await sut(ctx);

        // Assert
        expect(await rewrittenRefs(ctx)).toEqual([]);
      });
    });
  });
});

/** main: base, m1, u1; side s1 off m1; topic c1 off base merges side — s1's block is a cousin. */
const cousinSeed = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
  );
  await commitFile(ctx, 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await commitFile(ctx, 'c1');
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, 'm1');
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await commitFile(ctx, 's1');
  await checkout(ctx, { rev: 'topic' });
  await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
  await branchDelete(ctx, { name: 'side', force: true });
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, 'u1');
  await checkout(ctx, { rev: 'topic' });
  return ctx;
};

/** The merge resolved a `y` add/add conflict by hand, so replaying it conflicts again. */
const conflictingSeed = async (
  ctx: Context = createMemoryContext(),
): Promise<{ ctx: Context; merge: ObjectId }> => {
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
  );
  await commitFile(ctx, 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await commitFile(ctx, 'c1');
  await branchCreate(ctx, { name: 'side' });
  await checkout(ctx, { rev: 'side' });
  await commitFile(ctx, 'y', 's\n');
  await checkout(ctx, { rev: 'topic' });
  await commitFile(ctx, 'y', 't\n');
  await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y`, 'st\n');
  await add(ctx, ['y']);
  const merge = (await commit(ctx, { message: "Merge branch 'side' into topic", author: AUTHOR }))
    .id;
  await commitFile(ctx, 'c3');
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, 'u1');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, merge };
};

describe('rebaseContinue into a merge line an untracked occupant refuses', () => {
  /** The rebase stops on c2; its resolution continues into the merge, which adds `y`. */
  const seedStoppedBeforeMerge = async (): Promise<{ ctx: Context; merge: ObjectId }> => {
    const { ctx } = await seed();
    const merge = (await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName)))
      .parents[0] as ObjectId;
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, 'c2', 'main\n');
    await checkout(ctx, { rev: 'topic' });
    const stop = await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
    expect(stop.kind).toBe('conflict');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c2`, 'resolved\n');
    await add(ctx, ['c2']);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y`, 'occ\n');
    return { ctx, merge };
  };

  const refusal = async (ctx: Context): Promise<unknown> => {
    try {
      await rebaseContinue(ctx);
    } catch (err) {
      return (err as TsgitError).data;
    }
    throw new Error('expected an error');
  };

  const state = (ctx: Context, name: string): Promise<string> =>
    gitFile(ctx, `rebase-merge/${name}`);

  describe('Given the occupant sits where the merge adds a path', () => {
    describe('When the rebase continues', () => {
      it('Then it refuses and leaves the occupant and HEAD on the resolved pick', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeMerge();
        const sut = refusal;

        // Act
        const data = await sut(ctx);

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['y'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/y`)).toBe('occ\n');
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, head)).message).toBe('c2\n');
      });

      it('Then the todo heads with the merge line, done ends with it and REBASE_HEAD names the original merge', async () => {
        // Arrange
        const { ctx, merge } = await seedStoppedBeforeMerge();
        const sut = refusal;

        // Act
        await sut(ctx);

        // Assert
        const line = `merge -C ${merge} side # Merge branch 'side' into topic\n`;
        expect((await state(ctx, 'git-rebase-todo')).startsWith(line)).toBe(true);
        expect((await state(ctx, 'done')).endsWith(line)).toBe(true);
        expect(await gitFile(ctx, 'REBASE_HEAD')).toBe(`${merge}\n`);
      });

      it('Then end and msgnum advance and no message, patch or stopped-sha remain', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeMerge();
        const sut = refusal;

        // Act
        await sut(ctx);

        // Assert
        expect(await state(ctx, 'msgnum')).toBe('9\n');
        expect(await state(ctx, 'end')).toBe('10\n');
        for (const stale of ['message', 'patch', 'stopped-sha']) {
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/${stale}`)).toBe(false);
        }
      });

      it("Then author-script holds the merge's author, not the earlier stop's", async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeMerge();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/rebase-merge/author-script`,
          "GIT_AUTHOR_NAME='Earlier'\nGIT_AUTHOR_EMAIL='earlier@y'\nGIT_AUTHOR_DATE='@1 +0000'\n",
        );
        const sut = refusal;

        // Act
        await sut(ctx);

        // Assert
        expect(await state(ctx, 'author-script')).toBe(
          "GIT_AUTHOR_NAME='Feat'\nGIT_AUTHOR_EMAIL='feat@y'\nGIT_AUTHOR_DATE='@100 +0000'\n",
        );
      });
    });

    describe('When the occupant is removed and the rebase continues again', () => {
      it('Then the merge is recreated and the rebase finishes', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeMerge();
        await refusal(ctx);
        await ctx.fs.rm(`${ctx.layout.workDir}/y`);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });
});

describe('rebaseContinue into a reset step an untracked occupant refuses', () => {
  interface Seeded {
    readonly ctx: Context;
    readonly c1: ObjectId;
    readonly s1: ObjectId;
    readonly merge: ObjectId;
  }

  /** The side commit deletes `p` and conflicts on `k` with main; the reset step after it restores `p`. */
  const seedStoppedBeforeReset = async (opts: { detached: boolean }): Promise<Seeded> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.append(
      `${ctx.layout.gitDir}/config`,
      encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
    );
    await commitFile(ctx, 'p');
    await commitFile(ctx, 'k', 'base\n');
    await branchCreate(ctx, { name: 'topic' });
    await checkout(ctx, { rev: 'topic' });
    const c1 = await commitFile(ctx, 'c1');
    await checkout(ctx, { rev: 'main' });
    await branchCreate(ctx, { name: 'side' });
    await checkout(ctx, { rev: 'side' });
    await rm(ctx, ['p']);
    const s1 = await commitFile(ctx, 'k', 'side\n');
    await checkout(ctx, { rev: 'topic' });
    await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
    const merge = await resolveRef(ctx, 'refs/heads/topic' as RefName);
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, 'k', 'main\n');
    await checkout(ctx, { rev: 'topic' });
    if (opts.detached) await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${merge}\n`);
    const stop = await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
    expect(stop.kind).toBe('conflict');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/k`, 'resolved\n');
    await add(ctx, ['k']);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/p`, 'occupant\n');
    return { ctx, c1, s1, merge };
  };

  const refuse = async (ctx: Context): Promise<unknown> => {
    try {
      await rebaseContinue(ctx);
    } catch (err) {
      return (err as TsgitError).data;
    }
    throw new Error('expected an error');
  };

  const state = (ctx: Context, name: string): Promise<string> =>
    gitFile(ctx, `rebase-merge/${name}`);

  describe('Given the occupant sits where the reset step restores a path', () => {
    describe('When the rebase continues', () => {
      it('Then it refuses and keeps the occupant', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeReset({ detached: false });
        const sut = refuse;

        // Act
        const data = await sut(ctx);

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['p'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/p`)).toBe('occupant\n');
      });

      it('Then the refused reset stays at the head of the todo and at the end of done', async () => {
        // Arrange
        const { ctx, c1, s1, merge } = await seedStoppedBeforeReset({ detached: false });
        const sut = refuse;

        // Act
        await sut(ctx);

        // Assert
        expect(await state(ctx, 'git-rebase-todo')).toBe(
          `reset onto\npick ${c1} # c1\nmerge -C ${merge} side # Merge branch 'side' into topic\n`,
        );
        expect(await state(ctx, 'done')).toBe(
          `label onto\n\nreset onto\npick ${s1} # k\nlabel side\n\nreset onto\n`,
        );
        expect(await state(ctx, 'end')).toBe('7\n');
        expect(await state(ctx, 'msgnum')).toBe('5\n');
      });

      it('Then head-name names the branch', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeReset({ detached: false });
        const sut = refuse;

        // Act
        await sut(ctx);

        // Assert
        expect(await state(ctx, 'head-name')).toBe('refs/heads/topic\n');
      });
    });

    describe('When the occupant is removed and the rebase continues again', () => {
      it('Then the rescheduled reset runs, the merge is recreated and the labels are cleaned', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeReset({ detached: false });
        await refuse(ctx);
        await ctx.fs.rm(`${ctx.layout.workDir}/p`);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        expect(tip.parents).toHaveLength(2);
        expect(await rewrittenRefs(ctx)).toEqual([]);
      });
    });

    describe('When HEAD was detached and the rebase continues', () => {
      it('Then head-name records a detached rebase', async () => {
        // Arrange
        const { ctx } = await seedStoppedBeforeReset({ detached: true });
        const sut = refuse;

        // Act
        await sut(ctx);

        // Assert
        expect(await state(ctx, 'head-name')).toBe('detached HEAD\n');
      });
    });
  });
});

const MERGE_MESSAGE = "Merge branch 'side' into topic\n";
const OCTOPUS_MESSAGE = "Merge branches 's1' and 's2' into topic\n";

/** A side branch off the base, merged into the checked-out topic with a merge commit. */
const mergeSideOffBase = async (ctx: Context): Promise<void> => {
  await branchCreate(ctx, { name: 's3', startPoint: 'refs/heads/s1~1' });
  await checkout(ctx, { rev: 's3' });
  await commitFile(ctx, 's3');
  await checkout(ctx, { rev: 'topic' });
  await mergeRun(ctx, { rev: 's3', fastForward: 'never', author: AUTHOR });
};

/** A merge commit naming s1, already an ancestor of the octopus: replaying it changes nothing. */
const mergeAlreadyMergedSide = async (ctx: Context, octopus: ObjectId): Promise<void> => {
  const redundant = await createCommit(ctx, {
    tree: (await readCommit(ctx, octopus)).tree,
    parents: [octopus, await resolveRef(ctx, 'refs/heads/s1' as RefName)],
    author: AUTHOR,
    committer: AUTHOR,
    message: 'merge s1 again\n',
  });
  await updateRef(ctx, 'refs/heads/topic' as RefName, redundant, {
    expected: octopus,
    reflogMessage: 'redundant',
  });
};

/**
 * base (with f); s1 and s2 off base; topic: p sets f, an octopus of p, s1 and s2, q; main gains m.
 * `conflictOn` names the head whose change to f collides with p's, so replaying the octopus
 * stops on that head (`last`, resolved by hand) or fails on an earlier head (`first`).
 */
const octopusSeed = async (
  conflictOn: 'first' | 'last' | 'clean' | 'fast-forward',
  script?: Partial<Record<HookName, HookScript>>,
  tail: 'pick' | 'merge' | 'redundant-merge' = 'pick',
): Promise<{ ctx: Context; octopus: ObjectId; p: ObjectId; log: ScriptedHookCall[] }> => {
  let ctx!: Context;
  const live: Partial<Record<HookName, HookScript>> = {};
  const { runner, log } = scriptedHookRunner(() => ctx, live);
  ctx = createMemoryContext(script === undefined ? {} : { hooks: runner });
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
  );
  await commitFile(ctx, 'base');
  await commitFile(ctx, 'f', 'base\n');
  const shape = conflictOn === 'fast-forward' ? 'clean' : conflictOn;
  const sides =
    shape === 'first'
      ? ({ s1: ['f', 'S1\n'], s2: ['s2', 's2\n'] } as const)
      : ({ s1: ['s1', 's1\n'], s2: [shape === 'last' ? 'f' : 's2', 'S2\n'] } as const);
  for (const side of ['s1', 's2'] as const) {
    await branchCreate(ctx, { name: side });
    await checkout(ctx, { rev: side });
    await commitFile(ctx, sides[side][0], sides[side][1]);
    await checkout(ctx, { rev: 'main' });
  }
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const p = await commitFile(ctx, 'f', 'P\n');
  const resolved = {
    clean: { s1: 's1\n', s2: 'S2\n' },
    last: { f: 'R\n', s1: 's1\n' },
    first: { f: 'S1\n', s2: 's2\n' },
  }[shape];
  for (const [name, body] of Object.entries(resolved)) {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, body);
    await add(ctx, [name]);
  }
  const scratch = await commit(ctx, { message: 'scratch', author: AUTHOR });
  const octopus = await createCommit(ctx, {
    tree: (await readCommit(ctx, scratch.id)).tree,
    parents: [
      p,
      await resolveRef(ctx, 'refs/heads/s1' as RefName),
      await resolveRef(ctx, 'refs/heads/s2' as RefName),
    ],
    author: AUTHOR,
    committer: AUTHOR,
    message: OCTOPUS_MESSAGE,
  });
  await updateRef(ctx, 'refs/heads/topic' as RefName, octopus, {
    expected: scratch.id,
    reflogMessage: 'octopus',
  });
  if (tail === 'pick') await commitFile(ctx, 'q');
  else if (tail === 'merge') await mergeSideOffBase(ctx);
  else await mergeAlreadyMergedSide(ctx, octopus);
  if (conflictOn !== 'fast-forward') {
    await checkout(ctx, { rev: 'main' });
    await commitFile(ctx, 'm');
    await checkout(ctx, { rev: 'topic' });
  }
  log.length = 0;
  Object.assign(live, script);
  return { ctx, octopus, p, log };
};

/** The merge's parents in order, each as its message and parents: the rebased `p`, then the rebased sides. */
const octopusParents = async (
  ctx: Context,
  merge: CommitData,
): Promise<ReadonlyArray<{ message: string; parents: ReadonlyArray<ObjectId> }>> =>
  Promise.all(
    merge.parents.map(async (id) => {
      const { message, parents } = await readCommit(ctx, id);
      return { message, parents };
    }),
  );

const expectedOctopusParents = async (ctx: Context, lastHeadMessage: string) => {
  const main = await resolveRef(ctx, 'refs/heads/main' as RefName);
  return [
    { message: 'f\n', parents: [main] },
    { message: 's1\n', parents: [main] },
    { message: lastHeadMessage, parents: [main] },
  ];
};

describe('rebaseContinue on an octopus stop', () => {
  describe('Given an octopus whose last head conflicts', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then it stops on the octopus naming the conflicted path and records its rewrite to HEAD', async () => {
        // Arrange
        const { ctx, octopus } = await octopusSeed('last');
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result).toMatchObject({
          kind: 'conflict',
          commit: octopus,
          conflicts: [{ path: 'f', type: 'content' }],
        });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)).toBe(`${octopus} ${head}`);
        expect(await gitFile(ctx, 'MERGE_HEAD')).toHaveLength(82);
      });
    });
  });

  describe('Given an octopus whose first head conflicts with HEAD', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then it stops on the octopus with no conflicted path and no merge heads', async () => {
        // Arrange
        const { ctx, octopus } = await octopusSeed('first');
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result).toMatchObject({ kind: 'conflict', commit: octopus, conflicts: [] });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given an octopus stopped on its last head', () => {
    describe('When the rebase is skipped', () => {
      it('Then the merge is dropped and the next pick lands on the rebased parent', async () => {
        // Arrange
        const { ctx } = await octopusSeed('last');
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        const sut = rebaseSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const beneath = await readCommit(ctx, tip.parents[0]!);
        expect({
          tip: tip.message,
          beneath: beneath.message,
          parents: beneath.parents.length,
        }).toEqual({
          tip: 'q\n',
          beneath: 'f\n',
          parents: 1,
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given an octopus whose first head failed to merge', () => {
    describe('When the rebase is continued with nothing staged', () => {
      it('Then the merge is dropped and the next pick lands on the rebased parent', async () => {
        // Arrange
        const { ctx } = await octopusSeed('first');
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const beneath = await readCommit(ctx, tip.parents[0]!);
        expect({
          tip: tip.message,
          beneath: beneath.message,
          parents: beneath.parents.length,
        }).toEqual({
          tip: 'q\n',
          beneath: 'f\n',
          parents: 1,
        });
      });
    });
  });

  describe('Given the last head of an octopus conflicts and is resolved', () => {
    describe('When the rebase continued', () => {
      it('Then the resolution commits as the three-parent merge, as git does', async () => {
        // Arrange
        const { ctx } = await octopusSeed('last');
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'R\n');
        await add(ctx, ['f']);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const merge = await readCommit(ctx, tip.parents[0]!);
        expect(await octopusParents(ctx, merge)).toEqual(await expectedOctopusParents(ctx, 'f\n'));
        expect(await headReflog(ctx, 3)).toEqual([
          'rebase (finish): returning to refs/heads/topic',
          'rebase (pick): q',
          "rebase (continue): Merge branches 's1' and 's2' into topic",
        ]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(false);
      });
    });
  });
});

const pickPair = (ctx: Context, message: string) => [
  {
    name: 'prepare-commit-msg',
    args: [`${ctx.layout.gitDir}/COMMIT_EDITMSG`, 'message'],
    file: message,
  },
  { name: 'post-commit', args: [], file: undefined },
];

const hookCalls = (log: ReadonlyArray<ScriptedHookCall>) =>
  log
    .filter((call) => call.name !== 'post-rewrite')
    .map(({ name, args, file }) => ({ name, args, file }));

describe('rebaseRun recreating a clean octopus (merge hooks)', () => {
  describe('Given every merge hook wired', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the hooks fire in git order with the merge message file, and no commit hook fires', async () => {
        // Arrange
        const { ctx, log } = await octopusSeed('clean', {});
        const mergeMsg = `${ctx.layout.gitDir}/MERGE_MSG`;
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('rebased');
        expect(
          hookCalls(log).filter(
            (call) => call.name !== 'pre-rebase' && call.name !== 'post-checkout',
          ),
        ).toEqual([
          ...pickPair(ctx, 's1\n'),
          ...pickPair(ctx, 's2\n'),
          ...pickPair(ctx, 'f\n'),
          { name: 'pre-merge-commit', args: [], file: undefined },
          { name: 'prepare-commit-msg', args: [mergeMsg, 'merge'], file: OCTOPUS_MESSAGE },
          { name: 'commit-msg', args: [mergeMsg], file: OCTOPUS_MESSAGE },
          { name: 'post-merge', args: ['0'], file: undefined },
          ...pickPair(ctx, 'q\n'),
        ]);
      });
    });
  });
});

const REWRITTEN_MESSAGE = 'rewritten by a hook\n';

const topicMerge = async (ctx: Context): Promise<CommitData> => {
  const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
  return readCommit(ctx, tip.parents[0]!);
};

describe('rebaseRun recreating a clean octopus (merge hook effects)', () => {
  describe.each(['prepare-commit-msg', 'commit-msg'] as const)(
    'Given %s rewrites the message',
    (hook) => {
      describe('When rebased with rebaseMerges', () => {
        it('Then the merge carries the rewrite and the reflog keeps the octopus text', async () => {
          // Arrange
          const { ctx } = await octopusSeed('clean', { [hook]: { rewrite: REWRITTEN_MESSAGE } });
          const sut = rebaseRun;

          // Act
          await sut(ctx, { upstream: 'main', rebaseMerges: true });

          // Assert
          const merge = await topicMerge(ctx);
          expect(merge.message).toBe(REWRITTEN_MESSAGE);
          const reflog = (await readReflog(ctx, 'HEAD' as RefName)).map((e) => e.message);
          expect(reflog.some((m) => m.endsWith(": Merge made by the 'octopus' strategy."))).toBe(
            true,
          );
        });
      });
    },
  );

  describe('Given post-merge exits non-zero', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the rebase still finishes', async () => {
        // Arrange
        const { ctx } = await octopusSeed('clean', { 'post-merge': { exitCode: 1 } });
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });
});

const refusalOf = async (run: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await run();
  } catch (err) {
    return err as TsgitError;
  }
  throw new Error('expected a refusal');
};

describe('rebaseRun when a hook refuses the recreated two-parent merge', () => {
  describe('Given prepare-commit-msg exits 1 for the merge message only', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the stop is written, HOOK_FAILED is thrown and the merge is recorded against HEAD', async () => {
        // Arrange
        let ctx!: Context;
        let seen = '';
        const { runner } = scriptedHookRunner(() => ctx, {
          'prepare-commit-msg': {
            exitCode: 1,
            effect: async (c) => {
              seen = await c.fs.readUtf8(`${c.layout.gitDir}/COMMIT_EDITMSG`);
            },
            refuseWhen: () => seen === MERGE_MESSAGE,
          },
        });
        ctx = createMemoryContext({ hooks: runner });
        await seed({ ctx });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({ code: 'HOOK_FAILED', hook: 'prepare-commit-msg' });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)?.endsWith(` ${head}`)).toBe(true);
        expect(await gitFile(ctx, 'MERGE_MSG')).toBe(MERGE_MESSAGE);
        expect(await gitFile(ctx, 'MERGE_MODE')).toBe('no-ff');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });
});

describe('rebaseRun when a hook refuses the recreated octopus', () => {
  describe('Given pre-merge-commit exits 1', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the stop is written, then HOOK_FAILED is thrown and no message hook fired', async () => {
        // Arrange
        const { ctx, octopus, log } = await octopusSeed('clean', {
          'pre-merge-commit': { exitCode: 1 },
        });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'pre-merge-commit',
          exitCode: 1,
        });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await gitFile(ctx, 'MERGE_MSG')).toBe(`${OCTOPUS_MESSAGE}\n`);
        expect(await gitFile(ctx, 'MERGE_HEAD')).toHaveLength(82);
        expect(await gitFile(ctx, 'MERGE_MODE')).toBe('no-ff');
        expect(await gitFile(ctx, 'rebase-merge/stopped-sha')).toBe(`${octopus}\n`);
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)).toBe(`${octopus} ${head}`);
        expect(
          log.filter((call) => call.name === 'prepare-commit-msg').map((call) => call.args[1]),
        ).toEqual(['message', 'message', 'message']);
      });
    });
  });
});

describe('rebaseRun when a message hook refuses the recreated octopus', () => {
  describe('Given prepare-commit-msg exits 1', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then HOOK_FAILED names it and no later hook fired', async () => {
        // Arrange
        const { ctx, log } = await octopusSeed('clean', {
          'prepare-commit-msg': { exitCode: 1, refuseWhen: (args) => args[1] === 'merge' },
        });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(
          log
            .map((call) => call.name)
            .filter((name) => name.endsWith('merge') || name.startsWith('commit')),
        ).toEqual([]);
        expect(await gitFile(ctx, 'MERGE_MSG')).toBe(`${OCTOPUS_MESSAGE}\n`);
      });
    });
  });

  describe('Given prepare-commit-msg rewrote the message and commit-msg exits 1', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then HOOK_FAILED names commit-msg and MERGE_MSG is the original plus a line feed', async () => {
        // Arrange
        const { ctx } = await octopusSeed('clean', {
          'prepare-commit-msg': { rewrite: REWRITTEN_MESSAGE },
          'commit-msg': { exitCode: 1 },
        });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({ code: 'HOOK_FAILED', hook: 'commit-msg', exitCode: 1 });
        expect(await gitFile(ctx, 'MERGE_MSG')).toBe(`${OCTOPUS_MESSAGE}\n`);
      });
    });
  });
});

describe('rebaseRun when commit-msg empties the recreated octopus message', () => {
  describe('Given commit-msg rewrites the message to nothing', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then EMPTY_COMMIT_MESSAGE is thrown with the stop written and MERGE_MSG the original', async () => {
        // Arrange
        const { ctx, octopus } = await octopusSeed('clean', { 'commit-msg': { rewrite: '' } });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data.code).toBe('EMPTY_COMMIT_MESSAGE');
        expect(await gitFile(ctx, 'MERGE_MSG')).toBe(`${OCTOPUS_MESSAGE}\n`);
        expect(await gitFile(ctx, 'MERGE_HEAD')).toHaveLength(82);
        const done = (await gitFile(ctx, 'rebase-merge/done')).trimEnd().split('\n');
        expect(done.at(-1)).toMatch(/^merge /);
        expect(await gitFile(ctx, 'rebase-merge/stopped-sha')).toBe(`${octopus}\n`);
      });
    });
  });
});

describe('rebaseContinue and rebaseSkip after a refused octopus', () => {
  const refused = async () => {
    const seeded = await octopusSeed('clean', { 'pre-merge-commit': { exitCode: 1 } });
    await refusalOf(() => rebaseRun(seeded.ctx, { upstream: 'main', rebaseMerges: true }));
    return seeded;
  };

  describe('Given the merge hook refused', () => {
    describe('When the rebase is continued', () => {
      it('Then the three-parent merge keeps the original message and the next pick follows', async () => {
        // Arrange
        const { ctx } = await refused();
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const merge = await topicMerge(ctx);
        expect(merge.message).toBe(OCTOPUS_MESSAGE);
        expect(await octopusParents(ctx, merge)).toEqual(await expectedOctopusParents(ctx, 's2\n'));
      });
    });

    describe('When the rebase is skipped', () => {
      it('Then the merge is dropped and the next pick lands on the rebased parent', async () => {
        // Arrange
        const { ctx } = await refused();
        const sut = rebaseSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        expect((await readCommit(ctx, tip.parents[0]!)).parents).toHaveLength(1);
      });
    });
  });
});

describe('rebaseRun over an octopus that fast-forwards or fails before its last head', () => {
  describe('Given an octopus whose every line fast-forwards', () => {
    describe('When rebased with every merge hook wired', () => {
      it('Then no merge hook fires', async () => {
        // Arrange
        const { ctx, log } = await octopusSeed('fast-forward', {});
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(log.map((call) => call.name)).toEqual([
          'pre-rebase',
          'post-checkout',
          'post-rewrite',
        ]);
      });
    });
  });

  describe('Given an octopus whose first head fails to merge', () => {
    describe('When rebased with every merge hook wired', () => {
      it('Then no merge hook fires', async () => {
        // Arrange
        const { ctx, log } = await octopusSeed('first', {});
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(log.map((call) => call.name)).toEqual([
          'pre-rebase',
          'post-checkout',
          ...Array(3).fill(['prepare-commit-msg', 'post-commit']).flat(),
        ]);
      });

      it('Then continuing with nothing staged fires no merge hook either', async () => {
        // Arrange
        const { ctx, log } = await octopusSeed('first', {});
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });
        log.length = 0;
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(log.map((call) => call.name)).toEqual([
          'prepare-commit-msg',
          'post-commit',
          'post-rewrite',
        ]);
      });
    });
  });
});

const stagesZ: HookScript = {
  effect: async (ctx) => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z`, 'z\n');
    await add(ctx, ['z']);
  },
};

describe('rebaseRun when pre-merge-commit stages a change on the recreated octopus', () => {
  describe('Given the octopus is followed by a pick', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the octopus tree lacks the staged file', async () => {
        // Arrange
        const { ctx } = await octopusSeed('clean', { 'pre-merge-commit': stagesZ });
        const sut = rebaseRun;

        // Act
        await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        const head = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        const tree = await readObject(ctx, head.tree);
        expect(JSON.stringify(tree)).not.toContain('"z"');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/z`)).toBe(true);
      });

      it('Then the pick is refused with the staged path and left rescheduled', async () => {
        // Arrange
        const { ctx, octopus } = await octopusSeed('clean', { 'pre-merge-commit': stagesZ });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['z'],
          untracked: [],
        });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const done = (await gitFile(ctx, 'rebase-merge/done')).trimEnd().split('\n');
        const todo = (await gitFile(ctx, 'rebase-merge/git-rebase-todo')).trimEnd().split('\n');
        expect(done.at(-1)).toMatch(/^pick [0-9a-f]{40} # q$/);
        expect(todo[0]).toBe(done.at(-1));
        expect(todo).toHaveLength(1);
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)).toBe(`${octopus} ${head}`);
      });
    });
  });

  describe('Given pre-merge-commit ran without staging anything', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the pick after the octopus is replayed', async () => {
        // Arrange
        const { ctx } = await octopusSeed('clean', { 'pre-merge-commit': {} });
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });
});

describe('rebaseRun when post-merge stages a change on the recreated octopus', () => {
  describe('Given the octopus is followed by a pick', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the pick is refused with the staged path and left rescheduled', async () => {
        // Arrange
        const { ctx, octopus } = await octopusSeed('clean', {
          'pre-merge-commit': { installed: false },
          'post-merge': stagesZ,
        });
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['z'],
          untracked: [],
        });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const done = (await gitFile(ctx, 'rebase-merge/done')).trimEnd().split('\n');
        const todo = (await gitFile(ctx, 'rebase-merge/git-rebase-todo')).trimEnd().split('\n');
        expect(done.at(-1)).toMatch(/^pick [0-9a-f]{40} # q$/);
        expect(todo[0]).toBe(done.at(-1));
        expect(todo).toHaveLength(1);
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)).toBe(`${octopus} ${head}`);
      });
    });
  });
});

describe('rebaseRun when pre-merge-commit stages a change before a two-parent merge', () => {
  describe('Given the octopus is followed by a merge that changes the tree', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the merge is refused with the staged path and left rescheduled', async () => {
        // Arrange
        const { ctx, octopus } = await octopusSeed(
          'clean',
          { 'pre-merge-commit': stagesZ },
          'merge',
        );
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: 'main', rebaseMerges: true }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['z'],
          untracked: [],
        });
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const done = (await gitFile(ctx, 'rebase-merge/done')).trimEnd().split('\n');
        const todo = (await gitFile(ctx, 'rebase-merge/git-rebase-todo')).trimEnd().split('\n');
        expect(done.at(-1)).toMatch(/^merge -C [0-9a-f]{40} s3 # /);
        expect(await gitFile(ctx, 'MERGE_HEAD')).toBe(
          await resolveRef(ctx, 'refs/rewritten/s3' as RefName),
        );
        expect(await gitFile(ctx, 'MERGE_MODE')).toBe('no-ff');
        expect(todo[0]).toBe(done.at(-1));
        expect(todo).toHaveLength(1);
        const recorded = (await gitFile(ctx, 'rebase-merge/rewritten-list')).trimEnd().split('\n');
        expect(recorded.at(-1)).toBe(`${octopus} ${head}`);
      });
    });
  });

  describe('Given the merge after the octopus changes nothing', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the merge passes and the change stays staged', async () => {
        // Arrange
        const { ctx } = await octopusSeed(
          'clean',
          { 'pre-merge-commit': stagesZ },
          'redundant-merge',
        );
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/z`)).toBe(true);
      });
    });
  });
});

describe('rebaseRun when a pick hook stages a change before a recreated two-parent merge', () => {
  describe('Given post-commit stages an edit of a path the merge leaves alone after the pick of c2', () => {
    describe('When rebased with rebaseMerges', () => {
      it('Then the merge commits with the path as HEAD has it and the edit stays in the work tree only', async () => {
        // Arrange
        let ctx!: Context;
        let armed = false;
        const { runner } = scriptedHookRunner(() => ctx, {
          'post-commit': {
            effect: async (live) => {
              if (!armed) return;
              const head = await readCommit(live, await resolveRef(live, 'HEAD' as RefName));
              if (head.message !== 'c2\n') return;
              await live.fs.writeUtf8(`${live.layout.workDir}/c1`, 'c1\nhook\n');
              await add(live, ['c1']);
            },
          },
        });
        ctx = createMemoryContext({ hooks: runner });
        await seed({ ctx });
        armed = true;
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const merge = await readCommit(ctx, tip.parents[0]!);
        expect(merge.parents).toHaveLength(2);
        const mergeTree = await readObject(ctx, merge.tree);
        if (mergeTree.type !== 'tree') throw new Error('not a tree');
        const committed = mergeTree.entries.find((entry) => entry.name === 'c1');
        const before = await readObject(ctx, (await readCommit(ctx, merge.parents[0]!)).tree);
        if (before.type !== 'tree') throw new Error('not a tree');
        const headC1 = before.entries.find((entry) => entry.name === 'c1');
        const indexed = (await readIndex(ctx)).entries.find((entry) => entry.path === 'c1');
        expect(committed?.id).toBe(headC1?.id);
        expect(indexed?.id).toBe(committed?.id);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/c1`)).toBe('c1\nhook\n');
      });
    });
  });
});
