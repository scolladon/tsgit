import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { cherryPickRun } from '../../../../src/application/commands/cherry-pick.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { rebaseRun } from '../../../../src/application/commands/rebase.js';
import { revertRun } from '../../../../src/application/commands/revert.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 100,
  timezoneOffset: '+0000',
};
const ABBREV = 12;

const work = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;

const commitFile = async (
  ctx: Context,
  name: string,
  body: string,
  message: string,
): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(work(ctx, name), body);
  await add(ctx, [name]);
  return (await commit(ctx, { message, author: AUTHOR })).id;
};

const configure = async (ctx: Context): Promise<void> => {
  await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode(`\n[core]\n\tabbrev = ${ABBREV}\n`));
  invalidateConfigCache(ctx);
};

const seedRepository = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = ada@example.com\n'),
  );
  return ctx;
};

interface Seed {
  readonly ctx: Context;
  readonly picks: readonly [ObjectId, ObjectId];
}

/** topic: a clean commit, then one that conflicts with main. HEAD is left on `head`. */
const seedDiverged = async (head: 'main' | 'topic'): Promise<Seed> => {
  const ctx = await seedRepository();
  await commitFile(ctx, 'f.txt', 'l1\nl2\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const clean = await commitFile(ctx, 'a.txt', 'a\n', 't1');
  const conflicting = await commitFile(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
  await checkout(ctx, { rev: head });
  await configure(ctx);
  return { ctx, picks: [clean, conflicting] };
};

interface Stopped {
  readonly ctx: Context;
  readonly theirs: string;
}

const labelOf = (id: ObjectId, subject: string): string => `${id.slice(0, ABBREV)} (${subject})`;

const stopCherryPick = async (): Promise<Stopped> => {
  const { ctx, picks } = await seedDiverged('main');
  await cherryPickRun(ctx, { commits: [picks[1]] });
  return { ctx, theirs: labelOf(picks[1], 't2') };
};

const stopRevert = async (): Promise<Stopped> => {
  const ctx = await seedRepository();
  await commitFile(ctx, 'f.txt', 'l1\nl2\n', 'c1');
  const reverted = await commitFile(ctx, 'f.txt', 'l1\nX\n', 'c2');
  await commitFile(ctx, 'f.txt', 'l1\nY\n', 'c3');
  await configure(ctx);
  await revertRun(ctx, { commits: [reverted] });
  return { ctx, theirs: `parent of ${labelOf(reverted, 'c2')}` };
};

const stopRebase = async (): Promise<Stopped> => {
  const { ctx, picks } = await seedDiverged('topic');
  await rebaseRun(ctx, { upstream: 'main' });
  return { ctx, theirs: labelOf(picks[1], 't2') };
};

const stopInteractive = async (second: 'pick' | 'squash'): Promise<Stopped> => {
  const { ctx, picks } = await seedDiverged('topic');
  await rebaseRun(ctx, {
    upstream: 'main',
    interactive: [
      { action: 'pick', oid: picks[0] },
      { action: second, oid: picks[1] },
    ],
  });
  return { ctx, theirs: labelOf(picks[1], 't2') };
};

describe('conflict label abbreviation', () => {
  describe.each([
    { operation: 'a cherry-pick', sut: stopCherryPick },
    { operation: 'a revert', sut: stopRevert },
    { operation: 'a rebase', sut: stopRebase },
    { operation: 'an interactive rebase pick', sut: () => stopInteractive('pick') },
    { operation: 'an interactive rebase squash', sut: () => stopInteractive('squash') },
  ])('Given core.abbrev=12 and $operation', ({ sut }) => {
    describe('When it stops on a conflict', () => {
      it('Then the marker names the commit with 12 characters', async () => {
        // Arrange & Act
        const result = await sut();

        // Assert
        const text = await result.ctx.fs.readUtf8(work(result.ctx, 'f.txt'));
        expect(text).toContain(`>>>>>>> ${result.theirs}\n`);
      });
    });
  });
});
