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
  rebaseAbort,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../../../src/application/commands/rebase.js';
import { tagCreate } from '../../../../src/application/commands/tag.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { readCommitData } from '../../../../src/application/primitives/internal/read-commit-data.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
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

const reflogIds = async (
  ctx: Context,
  ref: string,
): Promise<ReadonlyArray<{ readonly oldId: string; readonly newId: string }>> =>
  (await readReflog(ctx, ref as RefName)).map(({ oldId, newId }) => ({ oldId, newId })).reverse();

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
const seed = async (hooks: MemoryHookRunner = new MemoryHookRunner()) => {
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
  const tree = (await readCommitData(ctx, t1)).tree;
  const blob = await writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode('not a commit'),
    id: '' as ObjectId,
  });
  await tagCreate(ctx, { name: 'tag-tree', target: tree, message: 'tag of a tree' });
  await checkout(ctx, { rev: 'topic' });
  return { ctx, hooks, base, t1, t2, s1, q1, merge, m1, o1, tree, blob };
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

      it('Then the stop writes an empty patch, as git does for a root commit', async () => {
        // Arrange
        const { ctx, t1, t2, base } = await seed();
        const sut = run;

        // Act
        await sut(ctx, [
          { action: 'pick', oid: t1 },
          { action: 'pick', oid: base },
          { action: 'pick', oid: t2 },
        ]);

        // Assert
        expect(await readMerge(ctx, 'patch')).toBe('');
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

const MISSING = '1'.repeat(40);

const refusalOf = async (
  ctx: Context,
  interactive: ReadonlyArray<RebaseInstruction>,
  extra: { readonly autostash?: boolean } = {},
): Promise<unknown> => {
  try {
    await rebaseRun(ctx, { upstream: 'main', interactive, ...extra });
  } catch (error) {
    return (error as { data: unknown }).data;
  }
  throw new Error('expected a refusal');
};

const expectNotStarted = async (ctx: Context): Promise<void> => {
  expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(true);
  expect(await readGit(ctx, 'HEAD')).toBe(`${await branchTip(ctx, 'main')}\n`);
  expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/git-rebase-todo`)).toBe(true);
  expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/done`)).toBe(false);
};

const looseObjectPath = (ctx: Context, oid: string): string =>
  `${ctx.layout.gitDir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;

describe('rebaseRun with a todo naming an unreadable object', () => {
  describe('Given a loose object whose bytes do not inflate', () => {
    describe('When the todo names it', () => {
      it('Then the line refuses as a missing object, as git reports it', async () => {
        // Arrange
        const s = await seed();
        await s.ctx.fs.write(looseObjectPath(s.ctx, s.blob), new TextEncoder().encode('garbage'));
        const sut = refusalOf;

        // Act
        const result = await sut(s.ctx, [
          { action: 'pick', oid: s.t1 },
          { action: 'pick', oid: s.blob },
        ]);

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [{ line: 2, action: 'pick', revision: s.blob, reason: 'missing-object' }],
        });
      });
    });
  });

  describe('Given an object read that fails with an error that is not a git fault', () => {
    describe('When the todo names that object', () => {
      it('Then the error propagates unchanged', async () => {
        // Arrange
        const s = await seed();
        const broken = new TypeError('read failed');
        const target = looseObjectPath(s.ctx, s.blob);
        const read = s.ctx.fs.read;
        const fs = {
          ...s.ctx.fs,
          read: (path: string) => (path === target ? Promise.reject(broken) : read(path)),
        };
        const ctx = { ...s.ctx, fs };
        const sut = rebaseRun;

        // Act
        const caught = await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: s.t1 },
            { action: 'pick', oid: s.blob },
          ],
        }).catch((error: unknown) => error);

        // Assert
        expect(caught).toBe(broken);
      });
    });
  });
});

describe('rebaseRun with a faulty todo', () => {
  describe('Given a todo whose second line is faulty', () => {
    type Row = {
      readonly title: string;
      readonly line: (s: Awaited<ReturnType<typeof seed>>) => RebaseInstruction;
      readonly fault: Record<string, unknown>;
    };
    const rows: ReadonlyArray<Row> = [
      {
        title: 'names no object',
        line: () => ({ action: 'pick', oid: 'nosuch' }),
        fault: { action: 'pick', revision: 'nosuch', reason: 'unresolvable' },
      },
      {
        title: 'is an abbreviation naming nothing',
        line: () => ({ action: 'pick', oid: '0000000' }),
        fault: { action: 'pick', revision: '0000000', reason: 'unresolvable' },
      },
      {
        title: 'is a full-width oid with no object',
        line: () => ({ action: 'pick', oid: MISSING }),
        fault: { action: 'pick', revision: MISSING, reason: 'missing-object' },
      },
      {
        title: 'names a tree',
        line: (s) => ({ action: 'pick', oid: s.tree }),
        fault: { action: 'pick', reason: 'not-a-commit', type: 'tree' },
      },
      {
        title: 'names a blob',
        line: (s) => ({ action: 'pick', oid: s.blob }),
        fault: { action: 'pick', reason: 'not-a-commit', type: 'blob' },
      },
      {
        title: 'names a tag of a tree',
        line: () => ({ action: 'pick', oid: 'tag-tree' }),
        fault: { action: 'pick', revision: 'tag-tree', reason: 'not-a-commit', type: 'tree' },
      },
      {
        title: 'is a drop of a tree',
        line: (s) => ({ action: 'drop', oid: s.tree }),
        fault: { action: 'drop', reason: 'not-a-commit', type: 'tree' },
      },
      {
        title: 'is a drop of a missing object',
        line: () => ({ action: 'drop', oid: MISSING }),
        fault: { action: 'drop', revision: MISSING, reason: 'missing-object' },
      },
    ];

    describe.each(rows)('When the line $title', ({ line, fault }) => {
      it('Then it refuses with that one fault on line 2', async () => {
        // Arrange
        const s = await seed();
        const sut = refusalOf;
        const instruction = line(s);

        // Act
        const result = await sut(s.ctx, [{ action: 'pick', oid: s.t1 }, instruction]);

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [{ line: 2, revision: instruction.oid, ...fault }],
        });
        await expectNotStarted(s.ctx);
      });
    });
  });

  describe('Given pick t1 then a line naming the merge commit', () => {
    describe.each(['pick', 'edit', 'reword', 'squash', 'fixup'] as const)(
      'When it is %s',
      (action) => {
        it('Then it refuses merge-commit on line 2', async () => {
          // Arrange
          const { ctx, t1, merge } = await seed();
          const sut = refusalOf;

          // Act
          const result = await sut(ctx, [
            { action: 'pick', oid: t1 },
            { action, oid: merge, ...(action === 'reword' ? { message: 'm\n' } : {}) },
          ]);

          // Assert
          expect(result).toEqual({
            code: 'REBASE_TODO_INVALID',
            faults: [{ line: 2, action, revision: merge, reason: 'merge-commit' }],
          });
          await expectNotStarted(ctx);
        });
      },
    );
  });

  describe('Given a squash or fixup with no previous commit', () => {
    type Row = {
      readonly title: string;
      readonly lines: (s: Awaited<ReturnType<typeof seed>>) => ReadonlyArray<RebaseInstruction>;
      readonly faults: (s: Awaited<ReturnType<typeof seed>>) => ReadonlyArray<unknown>;
    };
    const none = (line: number, action: string, revision: string) => ({
      line,
      action,
      revision,
      reason: 'no-previous-commit',
    });
    const rows: ReadonlyArray<Row> = [
      {
        title: 'squash t1 alone',
        lines: (s) => [{ action: 'squash', oid: s.t1 }],
        faults: (s) => [none(1, 'squash', s.t1)],
      },
      {
        title: 'fixup t1 then pick t2',
        lines: (s) => [
          { action: 'fixup', oid: s.t1 },
          { action: 'pick', oid: s.t2 },
        ],
        faults: (s) => [none(1, 'fixup', s.t1)],
      },
      {
        title: 'drop t1 then squash t2',
        lines: (s) => [
          { action: 'drop', oid: s.t1 },
          { action: 'squash', oid: s.t2 },
        ],
        faults: (s) => [none(2, 'squash', s.t2)],
      },
      {
        title: 'drop t1 then fixup t2',
        lines: (s) => [
          { action: 'drop', oid: s.t1 },
          { action: 'fixup', oid: s.t2 },
        ],
        faults: (s) => [none(2, 'fixup', s.t2)],
      },
      {
        title: 'squash s1 then pick t2',
        lines: (s) => [
          { action: 'squash', oid: s.s1 },
          { action: 'pick', oid: s.t2 },
        ],
        faults: (s) => [none(1, 'squash', s.s1)],
      },
      {
        title: 'squash t1 then squash t2 then pick s1',
        lines: (s) => [
          { action: 'squash', oid: s.t1 },
          { action: 'squash', oid: s.t2 },
          { action: 'pick', oid: s.s1 },
        ],
        faults: (s) => [none(1, 'squash', s.t1), none(2, 'squash', s.t2)],
      },
      {
        title: 'squash t1 then pick a tree',
        lines: (s) => [
          { action: 'squash', oid: s.t1 },
          { action: 'pick', oid: s.tree },
        ],
        faults: (s) => [
          none(1, 'squash', s.t1),
          { line: 2, action: 'pick', revision: s.tree, reason: 'not-a-commit', type: 'tree' },
        ],
      },
      {
        title: 'pick a tree then squash t1 (a failed line opens nothing)',
        lines: (s) => [
          { action: 'pick', oid: s.tree },
          { action: 'squash', oid: s.t1 },
        ],
        faults: (s) => [
          { line: 1, action: 'pick', revision: s.tree, reason: 'not-a-commit', type: 'tree' },
          none(2, 'squash', s.t1),
        ],
      },
      {
        title: 'squash the merge then pick t1 (a failed line gets no leading check)',
        lines: (s) => [
          { action: 'squash', oid: s.merge },
          { action: 'pick', oid: s.t1 },
        ],
        faults: (s) => [{ line: 1, action: 'squash', revision: s.merge, reason: 'merge-commit' }],
      },
      {
        title: 'pick a tree, pick nosuch, pick t2',
        lines: (s) => [
          { action: 'pick', oid: s.tree },
          { action: 'pick', oid: 'nosuch' },
          { action: 'pick', oid: s.t2 },
        ],
        faults: (s) => [
          { line: 1, action: 'pick', revision: s.tree, reason: 'not-a-commit', type: 'tree' },
          { line: 2, action: 'pick', revision: 'nosuch', reason: 'unresolvable' },
        ],
      },
    ];

    describe.each(rows)('When the todo is $title', ({ lines, faults }) => {
      it('Then it refuses with exactly the expected faults', async () => {
        // Arrange
        const s = await seed();
        const sut = refusalOf;

        // Act
        const result = await sut(s.ctx, lines(s));

        // Assert
        expect(result).toEqual({ code: 'REBASE_TODO_INVALID', faults: faults(s) });
        await expectNotStarted(s.ctx);
      });
    });
  });
});

const faultyTodoOf = (s: Awaited<ReturnType<typeof seed>>): ReadonlyArray<RebaseInstruction> => [
  { action: 'pick', oid: s.t1 },
  { action: 'pick', oid: s.tree },
  { action: 'pick', oid: s.t2 },
];

describe('rebaseRun refusing a faulty todo leaves git state', () => {
  const faultyTodo = faultyTodoOf;

  describe('Given pick t1, pick <tree>, pick t2', () => {
    describe('When run refuses', () => {
      it('Then post-checkout fired once with orig head, onto and 1, and no commit hook fired', async () => {
        // Arrange
        const s = await seed();
        const fired = s.hooks.calls.length;

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        const started = s.hooks.calls.slice(fired).map(({ name, args }) => ({ name, args }));
        expect(started).toEqual([
          { name: 'pre-rebase', args: ['main'] },
          { name: 'post-checkout', args: [s.t2, s.m1, '1'] },
        ]);
      });

      it('Then ORIG_HEAD is the old tip', async () => {
        // Arrange
        const s = await seed();

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await readGit(s.ctx, 'ORIG_HEAD')).toBe(`${s.t2}\n`);
      });

      it('Then HEAD is detached at onto with the start reflog entry', async () => {
        // Arrange
        const s = await seed();

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await readGit(s.ctx, 'HEAD')).toBe(`${s.m1}\n`);
        expect((await reflogMessages(s.ctx, 'HEAD'))[0]).toBe('rebase (start): checkout main');
      });

      it('Then the branch and its reflog are untouched', async () => {
        // Arrange
        const s = await seed();
        const before = await reflogMessages(s.ctx, 'refs/heads/topic');

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await branchTip(s.ctx, 'topic')).toBe(s.t2);
        expect(await reflogMessages(s.ctx, 'refs/heads/topic')).toEqual(before);
      });

      it('Then the live todo holds every line as given', async () => {
        // Arrange
        const s = await seed();

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(
          `pick ${s.t1}\npick ${s.tree}\npick ${s.t2}\n`,
        );
      });

      it('Then the backup is the default todo', async () => {
        // Arrange
        const s = await seed();

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await readMerge(s.ctx, 'git-rebase-todo.backup')).toBe(
          rebaseTodoBackup(
            [
              { action: 'pick', oid: s.t1, subject: 't1' },
              { action: 'pick', oid: s.t2, subject: 't2' },
            ],
            {
              shortUpstream: s.m1.slice(0, 7),
              shortOrigHead: s.t2.slice(0, 7),
              shortOnto: s.m1.slice(0, 7),
            },
          ),
        );
      });

      it('Then head-name is the branch and no done or REBASE_HEAD exists', async () => {
        // Arrange
        const s = await seed();

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await readMerge(s.ctx, 'head-name')).toBe('refs/heads/topic\n');
        expect(await ctx_exists(s.ctx, 'rebase-merge/done')).toBe(false);
        expect(await ctx_exists(s.ctx, 'REBASE_HEAD')).toBe(false);
      });

      it('Then the error still lists the fault', async () => {
        // Arrange
        const s = await seed();

        // Act
        const result = await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [
            { line: 2, action: 'pick', revision: s.tree, reason: 'not-a-commit', type: 'tree' },
          ],
        });
      });
    });
  });

  describe('Given a faulty todo opening with a commit outside the onto lineage', () => {
    describe('When run refuses', () => {
      it('Then HEAD is onto, not the leading line', async () => {
        // Arrange
        const s = await seed();

        // Act
        await refusalOf(s.ctx, [
          { action: 'pick', oid: s.o1 },
          { action: 'pick', oid: s.tree },
          { action: 'pick', oid: s.t1 },
        ]);

        // Assert
        expect(await readGit(s.ctx, 'HEAD')).toBe(`${s.m1}\n`);
      });
    });
  });

  describe('Given a dirty tracked file and autostash', () => {
    describe('When run refuses', () => {
      it('Then the autostash is recorded and the tree is clean', async () => {
        // Arrange
        const s = await seed();
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/t1`, 'dirty\n');

        // Act
        await refusalOf(s.ctx, faultyTodo(s), { autostash: true });

        // Assert
        expect((await readMerge(s.ctx, 'autostash')).trim()).toMatch(/^[0-9a-f]{40}$/);
        expect(await s.ctx.fs.exists(`${s.ctx.layout.workDir}/t1`)).toBe(false);
      });
    });
  });

  describe('Given a valueless commit.cleanup', () => {
    describe('When run refuses a faulty todo', () => {
      it('Then the cleanup refusal wins and nothing starts', async () => {
        // Arrange
        const s = await seed();
        await s.ctx.fs.append(`${s.ctx.layout.gitDir}/config`, encode('\n[commit]\n\tcleanup\n'));
        const fired = s.hooks.calls.length;

        // Act
        const result = await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        expect(await ctx_exists(s.ctx, 'ORIG_HEAD')).toBe(false);
        expect(await readGit(s.ctx, 'HEAD')).toBe('ref: refs/heads/topic\n');
        expect(
          s.hooks.calls.slice(fired).map((call) => [call.name, ...call.args].join(' ')),
        ).toEqual(['pre-rebase main']);
      });
    });
  });

  describe('Given an empty todo', () => {
    describe('When run', () => {
      it('Then it refuses before ORIG_HEAD', async () => {
        // Arrange
        const s = await seed();

        // Act
        const result = await refusalOf(s.ctx, []);

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'nothing to do',
        });
        expect(await ctx_exists(s.ctx, 'ORIG_HEAD')).toBe(false);
      });
    });
  });

  describe('Given the not-started state', () => {
    describe('When run again', () => {
      it('Then it refuses with a rebase in progress', async () => {
        // Arrange
        const s = await seed();
        await refusalOf(s.ctx, faultyTodo(s));

        // Act
        const result = await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(result).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'rebase' });
      });
    });
  });

  describe('Given a detached start', () => {
    describe('When run refuses', () => {
      it('Then head-name is detached HEAD', async () => {
        // Arrange
        const s = await seed();
        await checkout(s.ctx, { rev: s.t2 });

        // Act
        await refusalOf(s.ctx, faultyTodo(s));

        // Assert
        expect(await readMerge(s.ctx, 'head-name')).toBe('detached HEAD\n');
      });
    });
  });
});

describe('rebaseRun refusing a revision git cannot read back from a todo', () => {
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['a newline', 'main\npick main~1'],
    ['an inner space', 'main # x'],
    ['a leading space', ' main'],
    ['a tab', 'main\tx'],
    ['a vertical tab', 'main\vx'],
    ['a form feed', 'main\fx'],
    ['a carriage return', 'main\rx'],
    ['a NUL', 'main~1\u0000'],
    ['an empty string', ''],
  ];

  describe.each(rows)('Given the second instruction names a revision holding %s', (_name, oid) => {
    describe('When run is called', () => {
      it('Then it refuses with invalid-option naming the instruction and writes nothing', async () => {
        // Arrange
        const s = await seed();
        const sut = run;
        let data: unknown;

        // Act
        try {
          await sut(s.ctx, [
            { action: 'drop', oid: s.t1 },
            { action: 'pick', oid },
          ]);
        } catch (error) {
          data = (error as { data: unknown }).data;
        }

        // Assert
        expect(data).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'instruction 2 revision must be one word without whitespace',
        });
        expect(await ctx_exists(s.ctx, 'rebase-merge')).toBe(false);
        expect(await ctx_exists(s.ctx, 'ORIG_HEAD')).toBe(false);
      });
    });
  });
});

describe('rebase resuming a todo that refused', () => {
  const STATE_FILES = [
    'head-name',
    'onto',
    'orig-head',
    'git-rebase-todo',
    'git-rebase-todo.backup',
    'interactive',
    'no-reschedule-failed-exec',
  ] as const;

  const refused = async (extra: (s: Awaited<ReturnType<typeof seed>>) => RebaseInstruction) => {
    const s = await seed();
    await refusalOf(s.ctx, [
      { action: 'pick', oid: s.t1 },
      { action: 'pick', oid: s.tree },
      extra(s),
    ]);
    return s;
  };
  const refusedPickT2 = () => refused((s) => ({ action: 'pick', oid: s.t2 }));

  const repair = (s: Awaited<ReturnType<typeof seed>>, todo: string): Promise<void> =>
    s.ctx.fs.writeUtf8(`${s.ctx.layout.gitDir}/rebase-merge/git-rebase-todo`, todo);

  const snapshot = async (ctx: Context): Promise<ReadonlyArray<string>> => [
    ...(await Promise.all(STATE_FILES.map((name) => readMerge(ctx, name)))),
    ...(await Promise.all(['ORIG_HEAD', 'HEAD'].map((name) => readGit(ctx, name)))),
    String(await ctx_exists(ctx, 'rebase-merge/end')),
  ];

  const faultOnTree = (s: Awaited<ReturnType<typeof seed>>) => ({
    code: 'REBASE_TODO_INVALID',
    faults: [{ line: 2, action: 'pick', revision: s.tree, reason: 'not-a-commit', type: 'tree' }],
  });

  const dataOf = async (action: () => Promise<unknown>): Promise<unknown> => {
    try {
      await action();
    } catch (error) {
      return (error as { data: unknown }).data;
    }
    throw new Error('expected a refusal');
  };

  describe('Given pick t1, pick <tree>, pick t2 refused', () => {
    describe('When abort runs', () => {
      it('Then HEAD returns to refs/heads/topic with the abort reflog and the state is gone', async () => {
        // Arrange
        const s = await refusedPickT2();
        const sut = rebaseAbort;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readGit(s.ctx, 'HEAD')).toBe('ref: refs/heads/topic\n');
        expect((await reflogMessages(s.ctx, 'HEAD'))[0]).toBe(
          'rebase (abort): returning to refs/heads/topic',
        );
        expect(await ctx_exists(s.ctx, 'rebase-merge')).toBe(false);
        expect(await branchTip(s.ctx, 'topic')).toBe(s.t2);
      });
    });
  });

  describe('Given pick t1, pick <tree>, pick t2 refused', () => {
    describe('When abort runs', () => {
      it('Then no post-checkout is recorded for the abort', async () => {
        // Arrange
        const s = await refusedPickT2();
        const sut = rebaseAbort;
        const fired = s.hooks.calls.length;

        // Act
        await sut(s.ctx);

        // Assert
        expect(s.hooks.calls.slice(fired).map((call) => call.name)).not.toContain('post-checkout');
      });
    });
  });

  describe('Given pick t1, pick <tree>, pick t2 refused', () => {
    describe('When continue runs on the faulty todo', () => {
      it('Then it refuses with the same faults and no file changes', async () => {
        // Arrange
        const s = await refusedPickT2();
        const before = await snapshot(s.ctx);
        const sut = rebaseContinue;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual(faultOnTree(s));
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  describe('Given the faulty line deleted', () => {
    describe('When continue runs', () => {
      it('Then it finishes', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\npick ${s.t2}\n`);
        const sut = rebaseContinue;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const log = await reflogMessages(s.ctx, 'HEAD');
        expect(log).toContain('rebase (pick): t1');
        expect(log).toContain('rebase (pick): t2');
        expect(log[0]).toBe('rebase (finish): returning to refs/heads/topic');
        const rewrite = s.hooks.calls.find(
          (c) => c.name === 'post-rewrite' && c.args[0] === 'rebase',
        );
        expect(rewrite?.stdin.split('\n').map((row) => row.split(' ')[0])).toEqual([
          s.t1,
          s.t2,
          '',
        ]);
      });
    });
  });

  describe('Given an edit line repaired to carry no subject', () => {
    describe('When continue runs', () => {
      it('Then it stops at s1 and done holds both lines', async () => {
        // Arrange
        const s = await refused((x) => ({ action: 'edit', oid: x.s1 }));
        await repair(s, `pick ${s.t1}\nedit ${s.s1}\n`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(`pick ${s.t1}\nedit ${s.s1}\n`);
      });
    });
  });

  describe('Given an edit line repaired to carry the commit subjects', () => {
    describe('When continue runs', () => {
      it('Then done keeps the lines with their subjects', async () => {
        // Arrange
        const s = await refused((x) => ({ action: 'edit', oid: x.s1 }));
        await repair(s, `pick ${s.t1} # t1\nedit ${s.s1} # s1\n`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(`pick ${s.t1} # t1\nedit ${s.s1} # s1\n`);
      });
    });
  });

  describe('Given lines repaired with abbreviated object names', () => {
    describe('When continue runs', () => {
      it('Then done keeps the names as written', async () => {
        // Arrange
        const s = await refused((x) => ({ action: 'edit', oid: x.s1 }));
        const written = `pick ${s.t1.slice(0, 8)} # t1\nedit ${s.s1.slice(0, 8)} # s1\n`;
        await repair(s, written);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(written);
      });
    });
  });

  describe('Given pick o1 first and a faulty line, repaired to pick o1 then pick t1', () => {
    describe('When continue runs', () => {
      it('Then o1 is fast-forwarded and post-rewrite lists o1 first', async () => {
        // Arrange
        const s = await seed();
        await refusalOf(s.ctx, [
          { action: 'pick', oid: s.o1 },
          { action: 'pick', oid: s.tree },
          { action: 'pick', oid: s.t1 },
        ]);
        await repair(s, `pick ${s.o1}\npick ${s.t1}\n`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        const fastForward = (await readReflog(s.ctx, 'HEAD' as RefName)).find(
          (e) => e.message === 'rebase: fast-forward',
        );
        expect(fastForward?.newId).toBe(s.o1);
        const rewrite = s.hooks.calls.find(
          (c) => c.name === 'post-rewrite' && c.args[0] === 'rebase',
        );
        expect(rewrite?.stdin.split('\n')[0]).toBe(`${s.o1} ${s.o1}`);
      });
    });
  });

  describe('Given an unstaged change', () => {
    describe('When continue runs', () => {
      it('Then the existing unstaged refusal wins', async () => {
        // Arrange
        const s = await refusedPickT2();
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/a`, 'dirty\n');
        const sut = rebaseContinue;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a'],
          untracked: [],
        });
      });
    });
  });

  describe('Given the repaired todo and a staged change', () => {
    describe('When continue runs', () => {
      it('Then it refuses WORKING_TREE_DIRTY with the path and keeps the state', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\npick ${s.t2}\n`);
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/staged`, 's\n');
        await add(s.ctx, ['staged']);
        const sut = rebaseContinue;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['staged'],
          untracked: [],
        });
        expect(await ctx_exists(s.ctx, 'rebase-merge/git-rebase-todo')).toBe(true);
        expect(await ctx_exists(s.ctx, 'rebase-merge/done')).toBe(false);
      });
    });
  });

  describe('Given pick t1, pick <tree>, pick t2 refused', () => {
    describe('When skip runs on the faulty todo', () => {
      it('Then it refuses with the same faults and no state file changes', async () => {
        // Arrange
        const s = await refusedPickT2();
        const before = (await snapshot(s.ctx)).slice(0, -1);
        const sut = rebaseSkip;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual(faultOnTree(s));
        expect((await snapshot(s.ctx)).slice(0, -1)).toEqual(before);
      });
    });
  });

  describe('Given a dirty tracked file', () => {
    describe('When skip runs on the faulty todo', () => {
      it('Then the file is reset to HEAD before the refusal', async () => {
        // Arrange
        const s = await refusedPickT2();
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/a`, 'dirty\n');
        const sut = rebaseSkip;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual(faultOnTree(s));
        expect(await s.ctx.fs.readUtf8(`${s.ctx.layout.workDir}/a`)).toBe('1\n');
      });
    });
  });

  describe('Given the repaired todo', () => {
    describe('When skip runs', () => {
      it('Then it finishes as continue does', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\npick ${s.t2}\n`);
        const sut = rebaseSkip;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect((await reflogMessages(s.ctx, 'HEAD'))[0]).toBe(
          'rebase (finish): returning to refs/heads/topic',
        );
      });
    });
  });

  describe.each([
    ['continue', rebaseContinue],
    ['skip', rebaseSkip],
  ] as const)('Given a todo emptied of every byte', (name, resume) => {
    describe(`When ${name} runs`, () => {
      it('Then it refuses with no faulty line and leaves the state as it was', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, '');
        const before = await snapshot(s.ctx);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({ code: 'REBASE_TODO_INVALID', faults: [] });
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  const valueless = (s: Awaited<ReturnType<typeof seed>>): Promise<void> =>
    s.ctx.fs.append(`${s.ctx.layout.gitDir}/config`, encode('\n[commit]\n\tcleanup\n'));

  describe('Given a refused todo and a valueless commit.cleanup', () => {
    describe('When continue runs', () => {
      it('Then the cleanup refusal wins over the todo refusal and the state is unchanged', async () => {
        // Arrange
        const s = await refusedPickT2();
        await valueless(s);
        const before = await snapshot(s.ctx);
        const sut = rebaseContinue;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'commit.cleanup',
          source: `${s.ctx.layout.gitDir}/config`,
          line: 11,
        });
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });

    describe('When skip runs on a dirty tracked file', () => {
      it('Then the file is reset, the cleanup refusal wins and the state is unchanged', async () => {
        // Arrange
        const s = await refusedPickT2();
        await valueless(s);
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/a`, 'dirty\n');
        const before = await snapshot(s.ctx);
        const sut = rebaseSkip;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'commit.cleanup',
          source: `${s.ctx.layout.gitDir}/config`,
          line: 11,
        });
        expect(await s.ctx.fs.readUtf8(`${s.ctx.layout.workDir}/a`)).toBe('1\n');
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  describe.each([
    ['continue', rebaseContinue],
    ['skip', rebaseSkip],
  ] as const)('Given a repaired todo holding label, pick, reset and pick', (name, resume) => {
    describe(`When ${name} runs`, () => {
      it('Then it refuses the unsupported lines and leaves the state as it was', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `label here\npick ${s.t1}\nreset here\npick ${s.t2}\n`);
        const before = await snapshot(s.ctx);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'interactive instructions cannot carry merges',
        });
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  describe.each([
    ['label', (s: { t1: string }) => `l here\npick ${s.t1}\n`],
    ['reset', (s: { t1: string }) => `pick ${s.t1}\nt here\n`],
    ['reset with a subject', (s: { t1: string }) => `pick ${s.t1}\nt here # onto\n`],
    ['merge', (s: { t1: string; merge: string }) => `pick ${s.t1}\nm -C ${s.merge} here # merge\n`],
  ])('Given a repaired todo holding the one-letter %s verb', (_name, todo) => {
    describe.each([
      ['continue', rebaseContinue],
      ['skip', rebaseSkip],
    ] as const)('When %s runs', (_resume, resume) => {
      it('Then it refuses as it does the full verb and leaves the state as it was', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, todo(s));
        const before = await snapshot(s.ctx);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'interactive instructions cannot carry merges',
        });
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  describe.each([
    ['exec', 'exec echo hi'],
    ['x', 'x echo hi'],
    ['break', 'break'],
    ['b', 'b'],
    ['update-ref', 'update-ref refs/heads/foo'],
    ['u', 'u refs/heads/foo'],
  ])('Given a repaired todo holding the %s verb', (_name, line) => {
    describe.each([
      ['continue', rebaseContinue],
      ['skip', rebaseSkip],
    ] as const)('When %s runs', (_resume, resume) => {
      it('Then it refuses the verb as an unsupported interactive instruction and leaves the state as it was', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\n${line}\n`);
        const before = await snapshot(s.ctx);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'interactive instructions cannot carry exec, break or update-ref',
        });
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  describe('Given a repaired todo holding a merge line', () => {
    describe('When continue runs', () => {
      it('Then it refuses the unsupported line', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\nmerge -C ${s.merge} here # merge\n`);
        const sut = rebaseContinue;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'interactive instructions cannot carry merges',
        });
      });
    });
  });

  describe.each([
    ['one-letter verbs', (s: { t1: string; t2: string }) => `p ${s.t1}\nd ${s.t2}\n`],
    [
      'text after the object name',
      (s: { t1: string; t2: string }) => `pick ${s.t1} t1\npick ${s.t2} t2 more\n`,
    ],
    [
      'indented, tab-separated lines',
      (s: { t1: string; t2: string }) => `  pick\t${s.t1}\n\tp ${s.t2}\n`,
    ],
  ])('Given a repaired todo using %s', (_name, todoOf) => {
    describe('When continue runs', () => {
      it('Then the lines replay as git replays them', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, todoOf(s));
        const sut = rebaseContinue;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await ctx_exists(s.ctx, 'rebase-merge')).toBe(false);
      });
    });
  });

  describe.each([
    ['continue', rebaseContinue],
    ['skip', rebaseSkip],
  ] as const)('Given a repaired todo holding a fixup -C line', (name, resume) => {
    describe(`When ${name} runs`, () => {
      it('Then it refuses the unsupported line and leaves the state as it was', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\nfixup -C ${s.t2}\n`);
        const before = await snapshot(s.ctx);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'interactive instructions cannot carry fixup -C or fixup -c',
        });
        expect(await snapshot(s.ctx)).toEqual(before);
      });
    });
  });

  describe.each([
    ['continue', rebaseContinue],
    ['skip', rebaseSkip],
  ] as const)('Given an edit stop whose remaining todo holds a fixup -c line', (name, resume) => {
    describe(`When ${name} runs`, () => {
      it('Then it refuses the unsupported line and leaves the todo as it was', async () => {
        // Arrange
        const s = await seed();
        await rebaseRun(s.ctx, {
          upstream: 'main',
          interactive: [
            { action: 'edit', oid: s.t1 },
            { action: 'pick', oid: s.t2 },
          ],
        });
        await repair(s, `fixup -c ${s.t2}\n`);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'interactive instructions cannot carry fixup -C or fixup -c',
        });
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(`fixup -c ${s.t2}\n`);
      });
    });
  });

  describe.each([
    ['continue', rebaseContinue],
    ['skip', rebaseSkip],
  ] as const)('Given a repaired todo with comments and a faulty line', (name, resume) => {
    describe(`When ${name} runs`, () => {
      it('Then the fault is numbered by its line in the file, comments counted', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `# keep\npick ${s.t1}\n\n  # note\npick nosuch2\n`);
        const sut = resume;

        // Act
        const result = await dataOf(() => sut(s.ctx));

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [{ line: 5, action: 'pick', revision: 'nosuch2', reason: 'unresolvable' }],
        });
      });
    });
  });

  describe.each([
    ['continue', rebaseContinue],
    ['skip', rebaseSkip],
  ] as const)('Given a repaired todo written as a user would', (name, resume) => {
    describe(`When ${name} runs and stops on an edit`, () => {
      it('Then done and the live todo keep each line as written, comments included', async () => {
        // Arrange
        const s = await refusedPickT2();
        const abbreviated = s.t1.slice(0, 8);
        await repair(
          s,
          `# keep\npick ${abbreviated} t1\n\n  e\t${s.t2} no hash\n# tail\npick ${s.t1}\n`,
        );
        const sut = resume;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(
          `# keep\npick ${abbreviated} t1\n\n  e\t${s.t2} no hash\n`,
        );
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(`# tail\npick ${s.t1}\n`);
      });
    });
  });

  describe.each([
    ['a comment', '# tail\n', '# tail\n'],
    ['a comment and a blank line around it', '\n# tail\n\n', '\n# tail\n\n'],
    ['a comment with no final newline', '# tail', '# tail'],
    ['a blank line', '\n', '\n'],
    ['two comments', '# a\n# b\n', '# a\n# b\n'],
  ])('Given a repaired todo ending with %s after its last instruction', (_name, tail, kept) => {
    describe('When continue stops on the last edit', () => {
      it('Then the live todo keeps what follows the instruction, byte for byte', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\nedit ${s.t2}\n${tail}`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(kept);
        expect(await readMerge(s.ctx, 'done')).toBe(`pick ${s.t1}\nedit ${s.t2}\n`);
      });
    });

    describe('When continue stops on an earlier edit and then on the last', () => {
      it('Then the live todo keeps the tail at both stops', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `edit ${s.t1}\nedit ${s.t2}\n${tail}`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);
        const early = await readMerge(s.ctx, 'git-rebase-todo');
        await sut(s.ctx);

        // Assert
        expect(early).toBe(`edit ${s.t2}\n${kept}`);
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(kept);
      });
    });
  });

  describe('Given a repaired todo whose last instruction has no final newline', () => {
    describe('When continue stops on an earlier edit', () => {
      it('Then the live todo keeps that last line without a newline', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `edit ${s.t1}\npick ${s.t2}`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(`pick ${s.t2}`);
      });
    });

    describe('When continue stops on the last line, an edit', () => {
      it('Then done keeps that line without a newline and nothing is left to run', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\nedit ${s.t2}`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(`pick ${s.t1}\nedit ${s.t2}`);
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe('');
      });
    });

    describe('When continue stops on the edit and then finishes', () => {
      it('Then the rebase completes', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `edit ${s.t1}\npick ${s.t2}`);
        const sut = rebaseContinue;
        await sut(s.ctx);

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });

  describe.each([
    ['without a final newline', '', ''],
    ['with a trailing comment', '\n# tail', '\n# tail'],
  ])('Given a repaired todo ending in a pick %s', (_name, written, kept) => {
    describe('When continue passes the edit stop and meets an untracked file at the pick', () => {
      it('Then the pick stays rescheduled with its tail as read and done keeps it as read', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `edit ${s.t1}\npick ${s.t2}${written}`);
        const sut = rebaseContinue;
        await sut(s.ctx);
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/t2`, 'occupant\n');

        // Act
        await sut(s.ctx).catch(() => undefined);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(
          `edit ${s.t1}\npick ${s.t2}${written === '' ? '' : '\n'}`,
        );
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(`pick ${s.t2}${kept}`);
      });
    });
  });

  describe('Given a repaired todo with comments and a blank line before the pick that is refused', () => {
    describe('When continue meets an untracked file at that pick', () => {
      it('Then the live todo drops the consumed comments and done keeps them', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\n# c\n\npick ${s.t2} # sub\n# tail\n`);
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/t2`, 'occupant\n');
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx).catch(() => undefined);

        // Assert
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(`pick ${s.t2} # sub\n# tail\n`);
        expect(await readMerge(s.ctx, 'done')).toBe(`pick ${s.t1}\n# c\n\npick ${s.t2} # sub\n`);
      });
    });
  });

  describe('Given a repaired todo with comments and a blank line after the pick that is refused', () => {
    describe('When continue meets an untracked file at that pick', () => {
      it('Then the live todo keeps the comments before the later line', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, `pick ${s.t1}\npick ${s.t2}\n# c\n\npick ${s.t1}\n`);
        await s.ctx.fs.writeUtf8(`${s.ctx.layout.workDir}/t2`, 'occupant\n');
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx).catch(() => undefined);

        // Assert
        expect(await readMerge(s.ctx, 'git-rebase-todo')).toBe(
          `pick ${s.t2}\n# c\n\npick ${s.t1}\n`,
        );
      });
    });
  });

  describe('Given an edit stop whose live todo was rewritten by hand', () => {
    describe('When continue stops on the next edit', () => {
      it('Then done keeps the earlier lines and the hand-written one as written', async () => {
        // Arrange
        const s = await seed();
        await rebaseRun(s.ctx, {
          upstream: 'main',
          interactive: [
            { action: 'edit', oid: s.t1 },
            { action: 'pick', oid: s.t2 },
          ],
        });
        const doneBefore = await readMerge(s.ctx, 'done');
        await repair(s, `# next\ne ${s.t2.slice(0, 8)} words\n`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await readMerge(s.ctx, 'done')).toBe(
          `${doneBefore}# next\ne ${s.t2.slice(0, 8)} words\n`,
        );
      });
    });
  });

  describe('Given a pick rescheduled for an untracked file, the lines after it written by hand', () => {
    describe('When the file is removed and continue retries the pick', () => {
      it('Then done lists the hand-written lines as written', async () => {
        // Arrange
        const s = await seed();
        await rebaseRun(s.ctx, {
          upstream: 'main',
          interactive: [
            { action: 'edit', oid: s.t1 },
            { action: 'pick', oid: s.t2 },
          ],
        });
        const occupant = `${s.ctx.layout.workDir}/t2`;
        await s.ctx.fs.writeUtf8(occupant, 'occupant\n');
        await rebaseContinue(s.ctx).catch(() => undefined);
        const live = await readMerge(s.ctx, 'git-rebase-todo');
        await repair(
          s,
          `${live}d ${s.s1.slice(0, 8)} words\ne ${s.o1.slice(0, 8)}\npick ${s.q1.slice(0, 8)} # q\n`,
        );
        await s.ctx.fs.rm(occupant);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(live).toBe(`pick ${s.t2} # t2\n`);
        expect(await readGit(s.ctx, 'rebase-merge/done')).toContain(
          `d ${s.s1.slice(0, 8)} words\ne ${s.o1.slice(0, 8)}\n`,
        );
        expect(await readGit(s.ctx, 'rebase-merge/git-rebase-todo')).toBe(
          `pick ${s.q1.slice(0, 8)} # q\n`,
        );
      });
    });
  });

  describe('Given pick t1, reword t2 with a new message and a tree, refused', () => {
    describe('When the tree line is deleted and continue runs', () => {
      it('Then t2 keeps its own message', async () => {
        // Arrange
        const s = await seed();
        await refusalOf(s.ctx, [
          { action: 'pick', oid: s.t1 },
          { action: 'reword', oid: s.t2, message: 'NEW' },
          { action: 'pick', oid: s.tree },
        ]);
        await repair(s, `pick ${s.t1}\nreword ${s.t2}\n`);
        const sut = rebaseContinue;

        // Act
        await sut(s.ctx);

        // Assert
        expect(await messageOf(s.ctx, await branchTip(s.ctx, 'topic'))).toBe('t2\n');
      });
    });
  });

  describe.each([
    ['a comment', '# nothing\n'],
    ['a blank line', '\n'],
  ])('Given a todo holding only %s', (_name, todo) => {
    describe('When continue runs', () => {
      it('Then it finishes, as git does', async () => {
        // Arrange
        const s = await refusedPickT2();
        await repair(s, todo);
        const sut = rebaseContinue;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });
});

/** What a `post-checkout` hook sees of the repository the moment git fires it at the rebase start. */
interface StartSnapshot {
  readonly rebaseMerge: ReadonlyArray<string>;
  readonly origHeadExists: boolean;
  readonly headAttached: boolean;
  readonly todo: string | undefined;
  readonly done: string | undefined;
  readonly policy: string | undefined;
}

class StartProbe extends MemoryHookRunner {
  private ctx: Context | undefined;
  private snapshot: StartSnapshot | undefined;

  attach(ctx: Context): void {
    this.ctx = ctx;
  }

  get seen(): StartSnapshot {
    if (this.snapshot === undefined) throw new Error('post-checkout never fired');
    return this.snapshot;
  }

  override async run(request: Parameters<MemoryHookRunner['run']>[0]) {
    if (request.name === 'post-checkout' && this.ctx !== undefined) {
      this.snapshot = await snapshotOf(this.ctx);
    }
    return super.run(request);
  }
}

const snapshotOf = async (ctx: Context): Promise<StartSnapshot> => {
  const dir = `${ctx.layout.gitDir}/rebase-merge`;
  const present = await ctx.fs.exists(dir);
  const read = async (name: string): Promise<string | undefined> =>
    (await ctx.fs.exists(`${dir}/${name}`)) ? ctx.fs.readUtf8(`${dir}/${name}`) : undefined;
  return {
    rebaseMerge: present ? (await ctx.fs.readdir(dir)).map((entry) => entry.name).sort() : [],
    origHeadExists: await ctx_exists(ctx, 'ORIG_HEAD'),
    headAttached: (await readGit(ctx, 'HEAD')).startsWith('ref:'),
    todo: await read('git-rebase-todo'),
    done: await read('done'),
    policy: await read('drop_redundant_commits'),
  };
};

const BASIC_STATE = [
  'git-rebase-todo',
  'git-rebase-todo.backup',
  'head-name',
  'interactive',
  'no-reschedule-failed-exec',
  'onto',
  'orig-head',
];

const startProbed = async () => {
  const probe = new StartProbe();
  const s = await seed(probe);
  probe.attach(s.ctx);
  return { ...s, probe };
};

describe('rebase start writes its state before post-checkout fires', () => {
  describe('Given a valid interactive todo', () => {
    describe('When the rebase starts', () => {
      it("Then the hook sees git's basic state, ORIG_HEAD and a detached HEAD", async () => {
        // Arrange
        const s = await startProbed();
        const sut = run;

        // Act
        await sut(s.ctx, [
          { action: 'pick', oid: s.t1 },
          { action: 'edit', oid: s.t2 },
        ]);

        // Assert
        expect(s.probe.seen).toEqual({
          rebaseMerge: BASIC_STATE,
          origHeadExists: true,
          headAttached: false,
          todo: `pick ${s.t1} # t1\nedit ${s.t2} # t2\n`,
          done: undefined,
          policy: undefined,
        });
      });
    });
  });

  describe('Given a valid interactive todo whose leading pick folds into the start', () => {
    describe('When the rebase starts', () => {
      it('Then the hook sees the folded pick in done and the rest in the todo', async () => {
        // Arrange
        const s = await startProbed();

        // Act
        await rebaseRun(s.ctx, {
          upstream: s.base,
          interactive: [
            { action: 'pick', oid: s.t1 },
            { action: 'edit', oid: s.t2 },
          ],
        });

        // Assert
        expect(s.probe.seen.rebaseMerge).toEqual(['done', ...BASIC_STATE]);
        expect(s.probe.seen.done).toBe(`pick ${s.t1} # t1\n`);
        expect(s.probe.seen.todo).toBe(`edit ${s.t2} # t2\n`);
      });
    });
  });

  describe('Given a faulty interactive todo', () => {
    describe('When the rebase refuses it', () => {
      it("Then the hook sees git's basic state and ORIG_HEAD", async () => {
        // Arrange
        const s = await startProbed();
        const sut = refusalOf;

        // Act
        await sut(s.ctx, faultyTodoOf(s));

        // Assert
        expect(s.probe.seen.rebaseMerge).toEqual(BASIC_STATE);
        expect(s.probe.seen.origHeadExists).toBe(true);
        expect(s.probe.seen.headAttached).toBe(false);
      });
    });
  });

  describe('Given a plain rebase', () => {
    describe('When the rebase starts', () => {
      it('Then the hook sees the basic state plus the empty-commit policy and the whole todo', async () => {
        // Arrange
        const s = await startProbed();

        // Act
        await rebaseRun(s.ctx, { upstream: 'main' });

        // Assert
        expect(s.probe.seen.rebaseMerge).toEqual(['drop_redundant_commits', ...BASIC_STATE]);
        expect(s.probe.seen.origHeadExists).toBe(true);
        expect(s.probe.seen.todo).toBe(`pick ${s.t1} # t1\npick ${s.t2} # t2\n`);
        expect(s.probe.seen.policy).toBe('');
      });
    });
  });
});

const dataOfRun = async (
  ctx: Context,
  interactive: ReadonlyArray<RebaseInstruction>,
): Promise<unknown> => {
  try {
    await rebaseRun(ctx, { upstream: 'main', interactive });
  } catch (error) {
    return (error as { data: unknown }).data;
  }
  throw new Error('expected a refusal');
};

const dies = async (s: Awaited<ReturnType<typeof seed>>, revision: string) => {
  const data = await dataOfRun(s.ctx, [
    { action: 'pick', oid: s.t1 },
    { action: 'pick', oid: revision as ObjectId },
  ]);
  return { data };
};

describe('rebaseRun with a revision git dies on while it parses the todo', () => {
  describe.each([
    ['an upstream the branch lacks', 'topic@{u}', 'BRANCH_MARK_UNRESOLVED'],
    ['a reflog entry HEAD lacks', 'HEAD@{99}', 'REFLOG_ENTRY_OUT_OF_RANGE'],
  ])('Given a todo line naming %s', (_name, revision, code) => {
    describe('When run refuses', () => {
      it('Then the error propagates and no hook fired but pre-rebase', async () => {
        // Arrange
        const s = await seed();
        const fired = s.hooks.calls.length;
        const sut = dies;

        // Act
        const result = await sut(s, revision);

        // Assert
        expect((result.data as { code: string }).code).toBe(code);
        expect(s.hooks.calls.slice(fired).map((call) => call.name)).toEqual(['pre-rebase']);
      });

      it("Then git's basic state stays, HEAD stays on the branch and no ORIG_HEAD exists", async () => {
        // Arrange
        const s = await seed();
        const sut = dies;

        // Act
        await sut(s, revision);

        // Assert
        const snapshot = await snapshotOf(s.ctx);
        expect(snapshot.rebaseMerge).toEqual(BASIC_STATE);
        expect(snapshot.todo).toBe(`pick ${s.t1}\npick ${revision}\n`);
        expect(snapshot.headAttached).toBe(true);
        expect(snapshot.origHeadExists).toBe(false);
        expect(await readMerge(s.ctx, 'orig-head')).toBe(`${s.t2}\n`);
      });
    });
  });

  describe('Given the state a dying revision left', () => {
    describe('When abort runs', () => {
      it('Then HEAD logs the return twice, the branch is untouched and the state is gone', async () => {
        // Arrange
        const s = await seed();
        await dies(s, 'topic@{u}');
        const branchLog = await reflogMessages(s.ctx, 'refs/heads/topic');
        const sut = rebaseAbort;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result).toEqual({ head: s.t2, headName: 'refs/heads/topic' });
        expect((await reflogMessages(s.ctx, 'HEAD')).slice(0, 3)).toEqual([
          'rebase (abort): returning to refs/heads/topic',
          'rebase (abort): returning to refs/heads/topic',
          'checkout: moving from other to topic',
        ]);
        expect(await reflogMessages(s.ctx, 'refs/heads/topic')).toEqual(branchLog);
        expect(await readGit(s.ctx, 'HEAD')).toBe('ref: refs/heads/topic\n');
        expect(await ctx_exists(s.ctx, 'rebase-merge')).toBe(false);
      });
    });

    describe('When the branch moved on before abort runs', () => {
      it('Then the branch returns to the original tip with its own reflog entry', async () => {
        // Arrange
        const s = await seed();
        await dies(s, 'topic@{u}');
        await writeAddCommit(s.ctx, 'extra', 'extra\n', 'extra');
        const sut = rebaseAbort;

        const extra = await branchTip(s.ctx, 'topic');

        // Act
        await sut(s.ctx);

        // Assert
        expect(await branchTip(s.ctx, 'topic')).toBe(s.t2);
        expect((await reflogMessages(s.ctx, 'refs/heads/topic'))[0]).toBe(
          'rebase (abort): returning to refs/heads/topic',
        );
        expect((await reflogIds(s.ctx, 'refs/heads/topic'))[0]).toEqual({
          oldId: extra,
          newId: s.t2,
        });
        expect((await reflogIds(s.ctx, 'HEAD')).slice(0, 2)).toEqual([
          { oldId: s.t2, newId: s.t2 },
          { oldId: extra, newId: s.t2 },
        ]);
        expect(await ctx_exists(s.ctx, 'extra')).toBe(false);
      });
    });

    describe.each([
      ['continue', rebaseContinue],
      ['skip', rebaseSkip],
    ] as const)('When %s runs', (_name, resume) => {
      it('Then it dies on the same revision and leaves the state bytes alone', async () => {
        // Arrange
        const s = await seed();
        await dies(s, 'topic@{u}');
        const before = await snapshotOf(s.ctx);
        const sut = resume;

        // Act
        const error = await sut(s.ctx).catch((thrown: unknown) => thrown);

        // Assert
        expect((error as { data: { code: string } }).data.code).toBe('BRANCH_MARK_UNRESOLVED');
        expect(await snapshotOf(s.ctx)).toEqual(before);
      });
    });
  });
});

describe('rebaseAbort with HEAD attached to another branch', () => {
  describe('Given an edit stop and a checkout of other', () => {
    describe('When abort runs', () => {
      it('Then HEAD logs one return from other and the rebased branch gets no entry', async () => {
        // Arrange
        const s = await seed();
        await rebaseRun(s.ctx, { upstream: 'main', interactive: [{ action: 'edit', oid: s.t1 }] });
        await checkout(s.ctx, { rev: 'other' });
        const topicLog = await reflogMessages(s.ctx, 'refs/heads/topic');
        const sut = rebaseAbort;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result).toEqual({ head: s.t2, headName: 'refs/heads/topic' });
        expect((await reflogIds(s.ctx, 'HEAD')).slice(0, 2)).toEqual([
          { oldId: s.o1, newId: s.t2 },
          expect.objectContaining({ newId: s.o1 }),
        ]);
        expect((await reflogMessages(s.ctx, 'HEAD'))[0]).toBe(
          'rebase (abort): returning to refs/heads/topic',
        );
        expect(await reflogMessages(s.ctx, 'refs/heads/topic')).toEqual(topicLog);
        expect(await readGit(s.ctx, 'HEAD')).toBe('ref: refs/heads/topic\n');
        expect(await branchTip(s.ctx, 'topic')).toBe(s.t2);
      });
    });
  });
});

const ctx_exists = (ctx: Context, relative: string): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/${relative}`);
