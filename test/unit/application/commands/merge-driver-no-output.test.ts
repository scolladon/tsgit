import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryCommandRunner } from '../../../../src/adapters/memory/memory-command-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { rebaseRun } from '../../../../src/application/commands/rebase.js';
import { revertRun } from '../../../../src/application/commands/revert.js';
import { readCommitData } from '../../../../src/application/primitives/internal/read-commit-data.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const author: AuthorIdentity = {
  name: 'a',
  email: 'a@x',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};
const HEAD = 'HEAD' as RefName;
const DRIVER_CONFIG = '[merge "custom"]\n\tdriver = rm %A\n';

/** A driver that deletes the `%A` output file it was handed, the way `rm %A` does. */
const removesOutput = (ctx: () => Context) =>
  new MemoryCommandRunner(async (req) => {
    await ctx().fs.rm(`${req.cwd}/${req.command.split(' ')[1]}`);
    return 0;
  });

const commitFile = async (ctx: Context, body: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, body);
  await add(ctx, ['f']);
  await commit(ctx, { message: body, author });
};

/** `main` and `feature` both rewrite `f`, which the custom driver merges. */
const divergedRepo = async (): Promise<Context> => {
  let created: Context | undefined;
  const ctx = createMemoryContext({ command: removesOutput(() => created as Context) });
  created = ctx;
  await init(ctx);
  await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode(DRIVER_CONFIG));
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f merge=custom\n');
  await add(ctx, ['.gitattributes']);
  await commitFile(ctx, 'base\n');
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await commitFile(ctx, 'feature\n');
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, 'main\n');
  return ctx;
};

const dataOf = (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (error: unknown) => (error as TsgitError).data,
  );

const parentOf = async (ctx: Context, id: ObjectId): Promise<ObjectId> => {
  const { parents } = await readCommitData(ctx, id);
  return parents[0] as ObjectId;
};

const leftAtTop = async (ctx: Context): Promise<string[]> =>
  (await ctx.fs.readdir(`${ctx.layout.workDir}`))
    .map((entry) => entry.name)
    .filter((name) => name.startsWith('.merge_file_'));

describe('a merge driver that leaves no output', () => {
  describe.each(['ort', 'recursive'])('Given the %s strategy alone', (strategy) => {
    describe('When merge runs', () => {
      it('Then it fails that strategy and leaves HEAD and the temp files alone', async () => {
        // Arrange
        const ctx = await divergedRepo();
        const before = await resolveRef(ctx, HEAD);
        const sut = mergeRun;

        // Act
        const data = await dataOf(() => sut(ctx, { rev: 'feature', strategy, author }));

        // Assert
        expect(data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy });
        expect(await resolveRef(ctx, HEAD)).toBe(before);
        expect(await leftAtTop(ctx)).toEqual([]);
      });
    });
  });

  describe('Given the ort strategy then the recursive one', () => {
    describe('When merge runs', () => {
      it('Then each is tried and none handles the merge', async () => {
        // Arrange
        const ctx = await divergedRepo();
        const sut = mergeRun;

        // Act
        const data = await dataOf(() =>
          sut(ctx, { rev: 'feature', strategy: ['ort', 'recursive'], author }),
        );

        // Assert
        expect(data).toEqual({
          code: 'NO_MERGE_STRATEGY_HANDLED',
          strategies: ['ort', 'recursive'],
        });
      });
    });
  });

  describe('Given a topic rebased onto main', () => {
    describe('When the pick runs the driver', () => {
      it('Then the rebase fails the strategy and leaves the pick rescheduled', async () => {
        // Arrange
        const ctx = await divergedRepo();
        await checkout(ctx, { rev: 'feature' });
        const pick = await resolveRef(ctx, HEAD);
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'ort' });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${pick}\n`);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/msgnum`)).toBe('1\n');
        expect(await leftAtTop(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a sequence of two reverts, the first of which runs the driver', () => {
    describe('When revert runs', () => {
      it('Then it fails the strategy and leaves both reverts scheduled with no REVERT_HEAD', async () => {
        // Arrange
        const ctx = await divergedRepo();
        await commitFile(ctx, 'again\n');
        const second = await resolveRef(ctx, HEAD);
        const first = await parentOf(ctx, second);
        const sut = revertRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [first, second] }));

        // Assert
        expect(data).toEqual({ code: 'MERGE_STRATEGY_FAILED', strategy: 'ort' });
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n').filter((line) => line !== '')).toEqual([
          expect.stringMatching(new RegExp(`^revert ${first.slice(0, 7)}`)),
          expect.stringMatching(new RegExp(`^revert ${second.slice(0, 7)}`)),
        ]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REVERT_HEAD`)).toBe(false);
      });
    });
  });
});
