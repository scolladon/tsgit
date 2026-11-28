import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { log } from '../../../../src/application/commands/log.js';
import { rangeDiff } from '../../../../src/application/commands/range-diff.js';
import { show } from '../../../../src/application/commands/show.js';
import { whatchanged } from '../../../../src/application/commands/whatchanged.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { AuthorIdentity } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'A',
  email: 'a@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const REN = '[diff]\n\trenames = maybe\n';
const DRV = '[diff "foo"]\n\tbinary = maybe\n';

const seededRepo = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, '1\n2\n3\n');
  await add(ctx, ['a']);
  await commit(ctx, { message: 'one', author: AUTHOR });
  return ctx;
};

const appendConfig = async (ctx: Context, fragment: string): Promise<void> => {
  const path = `${ctx.layout.gitDir}/config`;
  const current = await ctx.fs.readUtf8(path);
  await ctx.fs.writeUtf8(path, current + fragment);
  invalidateConfigCache(ctx);
};

/** Runs `thunk`, capturing its rejection as a `TsgitError` so it can be asserted on. */
const catchTsgitError = async (thunk: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await thunk();
  } catch (err) {
    return err as TsgitError;
  }
  throw new Error('expected thunk to throw');
};

const UI_COMMANDS: ReadonlyArray<
  readonly [string, (ctx: Context, rev?: string) => Promise<unknown>]
> = [
  ['log', (ctx, rev) => log(ctx, rev === undefined ? {} : { rev })],
  ['show', (ctx, rev) => show(ctx, rev)],
  ['whatchanged', (ctx, rev) => whatchanged(ctx, rev === undefined ? {} : { rev })],
  [
    'rangeDiff',
    (ctx) =>
      rangeDiff(ctx, {
        old: { base: 'HEAD', tip: 'HEAD' },
        new: { base: 'HEAD', tip: 'HEAD' },
      }),
  ],
];

describe('Given a malformed diff.renames', () => {
  describe('When a ui-class command runs', () => {
    it.each(UI_COMMANDS)('Then %s refuses with the bad boolean', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames and an unknown revision', () => {
  describe('When log or show resolve the revision', () => {
    it.each(UI_COMMANDS.slice(0, 2))(
      'Then %s refuses on the config, not the revision',
      async (_name, run) => {
        // Arrange
        const ctx = await seededRepo();
        await appendConfig(ctx, REN);

        // Act
        const error = await catchTsgitError(() => run(ctx, 'nosuchrev'));

        // Assert
        expect(error.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'diff.renames' });
      },
    );
  });
});

describe('Given a malformed userdiff driver key', () => {
  describe('When a ui-class command runs', () => {
    it.each(UI_COMMANDS)(
      'Then %s refuses with the bad boolean on the driver',
      async (_name, run) => {
        // Arrange
        const ctx = await seededRepo();
        await appendConfig(ctx, DRV);

        // Act
        const error = await catchTsgitError(() => run(ctx));

        // Assert
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'diff.foo.binary',
          value: 'maybe',
        });
      },
    );
  });
});
