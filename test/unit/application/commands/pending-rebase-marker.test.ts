import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { cherryPickRun } from '../../../../src/application/commands/cherry-pick.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { mv } from '../../../../src/application/commands/mv.js';
import { rebaseRun } from '../../../../src/application/commands/rebase.js';
import { revertRun } from '../../../../src/application/commands/revert.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const writeAddCommit = async (ctx: Context, name: string, message: string): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, `${name}\n`);
  await add(ctx, [name]);
  return (await commit(ctx, { message, author })).id;
};

/** main: base then m1; topic off base adds t1. HEAD on topic. */
const seedDivergent = async (): Promise<{ ctx: Context; mainTip: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
  );
  await writeAddCommit(ctx, 'base.txt', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await writeAddCommit(ctx, 't1.txt', 't1');
  await checkout(ctx, { rev: 'main' });
  const mainTip = await writeAddCommit(ctx, 'm1.txt', 'm1');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, mainTip };
};

const plantRebaseDirectory = (ctx: Context): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/head-name`, 'refs/heads/topic\n');

const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    const data = (err as TsgitError).data;
    return data.code === 'OPERATION_IN_PROGRESS' ? data.operation : data.code;
  }
  return 'resolved';
};

const CONSUMERS: ReadonlyArray<{
  readonly name: string;
  readonly run: (ctx: Context) => Promise<unknown>;
}> = [
  { name: 'cherryPickRun', run: (ctx) => cherryPickRun(ctx, { commits: ['main'] }) },
  { name: 'revertRun', run: (ctx) => revertRun(ctx, { commits: ['HEAD'] }) },
  { name: 'rebaseRun', run: (ctx) => rebaseRun(ctx, { upstream: 'main' }) },
];

describe('pending rebase marker', () => {
  describe('Given a rebase state directory', () => {
    describe.each(CONSUMERS)('When $name runs', ({ run }) => {
      it('Then it refuses OPERATION_IN_PROGRESS rebase', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        await plantRebaseDirectory(ctx);

        // Act
        const result = await refusalOf(() => run(ctx));

        // Assert
        expect(result).toBe('rebase');
      });
    });

    describe('When add runs', () => {
      it('Then it stages the file', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        await plantRebaseDirectory(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/new.txt`, 'n\n');

        // Act
        const result = await refusalOf(() => add(ctx, ['new.txt']));

        // Assert
        expect(result).toBe('resolved');
      });
    });

    describe('When commit runs', () => {
      it('Then it commits', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        await plantRebaseDirectory(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/new.txt`, 'n\n');
        await add(ctx, ['new.txt']);

        // Act
        const result = await refusalOf(() => commit(ctx, { message: 'x', author }));

        // Assert
        expect(result).toBe('resolved');
      });
    });

    describe('When rebaseRun runs and CHERRY_PICK_HEAD or MERGE_HEAD is also present', () => {
      it.each(['CHERRY_PICK_HEAD', 'MERGE_HEAD'])(
        'Then %s does not displace the rebase refusal',
        async (marker) => {
          // Arrange
          const { ctx, mainTip } = await seedDivergent();
          await plantRebaseDirectory(ctx);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${marker}`, `${mainTip}\n`);

          // Act
          const result = await refusalOf(() => rebaseRun(ctx, { upstream: 'main' }));

          // Assert
          expect(result).toBe('rebase');
        },
      );
    });
  });

  describe('Given a rebase state directory and a merge', () => {
    describe('When mergeRun runs', () => {
      it('Then it merges', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        await plantRebaseDirectory(ctx);
        const sut = mergeRun;

        // Act
        const result = await refusalOf(() => sut(ctx, { rev: 'main' }));

        // Assert
        expect(result).toBe('resolved');
      });
    });
  });

  describe('Given a rebase state directory and no refusing marker', () => {
    describe.each([
      { name: 'mv', run: (ctx: Context) => mv(ctx, ['t1.txt'], 'moved.txt') },
      {
        name: 'sparseCheckoutSet',
        run: (ctx: Context) => sparseCheckoutSet(ctx, { patterns: ['t1.txt'] }),
      },
    ])('When $name runs', ({ run }) => {
      it('Then it runs', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        await plantRebaseDirectory(ctx);

        // Act
        const result = await refusalOf(() => run(ctx));

        // Assert
        expect(result).toBe('resolved');
      });
    });
  });

  describe('Given a REBASE_HEAD left by a finished rebase', () => {
    describe.each([
      { name: 'mergeRun', run: (ctx: Context) => mergeRun(ctx, { rev: 'main' }) },
      { name: 'rebaseRun', run: (ctx: Context) => rebaseRun(ctx, { upstream: 'main' }) },
    ])('When $name runs', ({ run }) => {
      it('Then it proceeds', async () => {
        // Arrange
        const { ctx, mainTip } = await seedDivergent();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`, `${mainTip}\n`);

        // Act
        const result = await refusalOf(() => run(ctx));

        // Assert
        expect(result).toBe('resolved');
      });
    });
  });
});
