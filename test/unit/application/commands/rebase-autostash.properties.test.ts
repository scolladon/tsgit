import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { rebaseRun } from '../../../../src/application/commands/rebase.js';
import { stashList } from '../../../../src/application/commands/stash.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { Context } from '../../../../src/ports/context.js';
import { refusingWrite } from '../primitives/fixtures.js';
import { seedStash, trackRaw } from './raw-name-before-removal-fixtures.js';
import { SUBMODULE_AUTHOR, workPath } from './submodule-fixtures.js';

const FILES = ['d/a', 'd/b', 'keep/a'];

const RUNS: ReadonlyArray<(ctx: Context) => Promise<unknown>> = [
  (ctx) => rebaseRun(ctx, { upstream: 'other', autostash: true }),
  (ctx) => rebaseRun(ctx, { upstream: 'main', autostash: true }),
  (ctx) => rebaseRun(ctx, { upstream: 'other', autostash: true, interactive: [] }),
  (ctx) => mergeRun(ctx, { rev: 'other', autostash: true, message: 'm', author: SUBMODULE_AUTHOR }),
];

const situation = fc.record({
  /** What may stand in the way: a raw file on disk, a state file that cannot be written. */
  tracksRaw: fc.boolean(),
  deniesState: fc.boolean(),
  edited: fc.uniqueArray(fc.constantFrom(...FILES), { minLength: 1 }),
  staged: fc.boolean(),
  run: fc.constantFrom(...RUNS),
});

/** `main` and `other` each add a file to a common base; `main` is checked out. */
const seed = async (tracksRaw: boolean): Promise<Context> => {
  const ctx = await seedStash(['a', 'b']);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Ada\n\temail = a@x\n'),
  );
  invalidateConfigCache(ctx);
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  await ctx.fs.writeUtf8(workPath(ctx, 'z'), 'z');
  await add(ctx, ['z']);
  await commit(ctx, { message: 'z', author: SUBMODULE_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(workPath(ctx, 'y'), 'y');
  await add(ctx, ['y']);
  if (tracksRaw) await trackRaw(ctx, ['f\uDCE9']);
  await commit(ctx, { message: 'y', author: SUBMODULE_AUTHOR });
  if (tracksRaw) await ctx.fs.writeUtf8(workPath(ctx, 'd/f\uDCE9'), 'tracked');
  return ctx;
};

const denied = (ctx: Context): Context =>
  refusingWrite(refusingWrite(ctx, 'rebase-merge/autostash'), 'MERGE_AUTOSTASH');

const attempt = async (run: () => Promise<unknown>): Promise<void> => {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
  }
};

/** The state files that name an autostash the run has yet to give back. */
const isRecorded = async (ctx: Context): Promise<boolean> =>
  (await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/autostash`)) ||
  (await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_AUTOSTASH`)) ||
  (await stashList(ctx)).entries.length > 0;

describe('Given any edits, and anything that makes a run with autostash refuse', () => {
  describe('When the run ends', () => {
    it('Then the edits are on disk or a recorded stash holds them', async () => {
      await fc.assert(
        fc.asyncProperty(situation, async ({ tracksRaw, deniesState, edited, staged, run }) => {
          // Arrange
          const ctx = await seed(tracksRaw);
          for (const file of edited) await ctx.fs.writeUtf8(workPath(ctx, file), 'precious');
          if (staged) await add(ctx, edited);
          const sut = attempt;

          // Act
          await sut(() => run(deniesState ? denied(ctx) : ctx));

          // Assert
          const contents = await Promise.all(
            edited.map((file) => ctx.fs.readUtf8(workPath(ctx, file))),
          );
          const isOnDisk = contents.every((content) => content === 'precious');
          expect(isOnDisk || (await isRecorded(ctx))).toBe(true);
        }),
        { numRuns: 60, seed: 3 },
      );
    });
  });
});
