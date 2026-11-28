import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { mergeAbort } from '../../../../src/application/commands/abort-merge.js';
import { add } from '../../../../src/application/commands/add.js';
import { blame } from '../../../../src/application/commands/blame.js';
import { catFile } from '../../../../src/application/commands/cat-file.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { mergeContinue } from '../../../../src/application/commands/continue-merge.js';
import { describe as describeCmd } from '../../../../src/application/commands/describe.js';
import { diff } from '../../../../src/application/commands/diff.js';
import { grep } from '../../../../src/application/commands/grep.js';
import { init } from '../../../../src/application/commands/init.js';
import { log } from '../../../../src/application/commands/log.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { notesRead } from '../../../../src/application/commands/notes.js';
import { rangeDiff } from '../../../../src/application/commands/range-diff.js';
import { reflog } from '../../../../src/application/commands/reflog.js';
import { show } from '../../../../src/application/commands/show.js';
import { status } from '../../../../src/application/commands/status.js';
import { tagCreate } from '../../../../src/application/commands/tag.js';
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

const IC = '[core]\n\tignorecase = maybe\n';

const DIFF_READERS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['diff', (ctx) => diff(ctx)],
  ['reflog', (ctx) => reflog(ctx)],
  ['notes.read', (ctx) => notesRead(ctx, { object: 'HEAD' })],
];

describe('Given a malformed diff.renames read by diff, reflog and notes', () => {
  describe('When diff, reflog or notes.read runs', () => {
    it.each(DIFF_READERS)('Then %s refuses with the bad boolean', async (_name, run) => {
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

describe('Given a malformed diff.renames and a reflog action outside the list', () => {
  describe('When reflog runs an action that reads no diff config', () => {
    it('Then exists resolves', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const result = await reflog(ctx, { action: 'exists', ref: 'HEAD' });

      // Assert
      expect(result).toEqual({ kind: 'exists', exists: true });
    });
  });
});

describe('Given a malformed diff.renames above a malformed core.ignorecase', () => {
  describe('When notes.read runs', () => {
    it('Then the eager core key wins', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN + IC);

      // Act
      const error = await catchTsgitError(() => notesRead(ctx, { object: 'HEAD' }));

      // Assert
      expect(error.data).toMatchObject({ key: 'core.ignorecase' });
    });
  });

  describe('When reflog lists', () => {
    it('Then the lower line wins', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN + IC);

      // Act
      const error = await catchTsgitError(() => reflog(ctx));

      // Assert
      expect(error.data).toMatchObject({ key: 'diff.renames' });
    });
  });
});

const VALUELESS_ALGORITHM = '[diff "foo"]\n\talgorithm\n';
const BOGUS_ALGORITHM = '[diff]\n\talgorithm = bogus\n';

const USERDIFF_COMMANDS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['grep', (ctx) => grep(ctx, { patterns: [/1/] })],
  ['catFile', (ctx) => catFile(ctx, { ids: [] })],
  ['blame', (ctx) => blame(ctx, 'a')],
];

describe('Given a valueless diff driver algorithm', () => {
  describe('When a userdiff-class or blame command runs', () => {
    it.each(USERDIFF_COMMANDS)('Then %s refuses with the missing value', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, VALUELESS_ALGORITHM);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_MISSING_VALUE',
        key: 'diff.foo.algorithm',
        line: 6,
      });
    });
  });
});

describe('Given an unknown diff.algorithm', () => {
  describe('When blame runs', () => {
    it('Then it refuses with the unknown value', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, BOGUS_ALGORITHM);

      // Act
      const error = await catchTsgitError(() => blame(ctx, 'a'));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_UNKNOWN_VALUE',
        key: 'diff.algorithm',
        value: 'bogus',
      });
    });
  });

  describe('When grep runs', () => {
    it('Then it resolves, userdiff reading no algorithm', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, BOGUS_ALGORITHM);

      // Act
      const outcome = grep(ctx, { patterns: [/1/] });

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

describe('Given a malformed diff.renames read by userdiff-class commands', () => {
  describe('When a userdiff-class or blame command runs', () => {
    it.each(USERDIFF_COMMANDS)('Then %s resolves', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, REN);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

const STATUS_RENAMES = '[status]\n\trenames = maybe\n';

describe('Given a malformed status.renames and a tagged repository', () => {
  describe('When describe runs with dirty', () => {
    it('Then it resolves, the dirty check reading no diff config', async () => {
      // Arrange
      const ctx = await seededRepo();
      await tagCreate(ctx, { name: 'v1', target: 'HEAD' });
      await appendConfig(ctx, STATUS_RENAMES);

      // Act
      const outcome = describeCmd(ctx, undefined, { dirty: true, tags: true });

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

const STATUS_COMMANDS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['status', (ctx) => status(ctx)],
  ['commit', (ctx) => commit(ctx, { message: 'two', author: AUTHOR, allowEmpty: true })],
];

describe('Given a malformed status.renames', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s refuses on status.renames', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, STATUS_RENAMES);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'status.renames',
        value: 'maybe',
      });
    });
  });
});

describe('Given a malformed diff.renames', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s refuses on diff.renames', async (_name, run) => {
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

describe('Given a malformed diff.renames followed by status.renames set to true', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s still refuses on diff.renames', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `${REN}[status]\n\trenames = true\n`);

      // Act
      const error = await catchTsgitError(() => run(ctx));

      // Assert
      expect(error.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'diff.renames' });
    });
  });
});

describe('Given a malformed diff.renames and status.renames set to false', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s resolves', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `[status]\n\trenames = false\n${REN}`);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

describe('Given a malformed core.ignorecase in a repository without a work tree', () => {
  describe('When status or commit runs', () => {
    it.each([
      ['status', 'status', (ctx: Context) => status(ctx)],
      ['commit', 'commit', (ctx: Context) => commit(ctx, { message: 'two', author: AUTHOR })],
    ] as const)('Then %s refuses on the missing work tree', async (_name, operation, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, IC);
      const { workDir: _workDir, ...layout } = ctx.layout;
      const bare: Context = { ...ctx, layout: { ...layout, bare: true } };

      // Act
      const error = await catchTsgitError(() => run(bare));

      // Assert
      expect(error.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation });
    });
  });
});

describe('Given status.renames set to true before a malformed diff.renames', () => {
  describe('When status or commit runs', () => {
    it.each(STATUS_COMMANDS)('Then %s resolves, the diff key left unparsed', async (_name, run) => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `[status]\n\trenames = true\n${REN}`);

      // Act
      const outcome = run(ctx);

      // Assert
      await expect(outcome).resolves.toBeDefined();
    });
  });
});

const withoutWorkTree = (ctx: Context): Context => {
  const { workDir: _workDir, ...layout } = ctx.layout;
  return { ...ctx, layout: { ...layout, bare: true } };
};

const MERGE_COMMANDS: ReadonlyArray<readonly [string, (ctx: Context) => Promise<unknown>]> = [
  ['mergeRun', (ctx) => mergeRun(ctx, { rev: 'side' })],
  ['mergeContinue', (ctx) => mergeContinue(ctx)],
  ['mergeAbort', (ctx) => mergeAbort(ctx)],
];

describe('Given a malformed diff.renames read by merge', () => {
  describe('When a merge command runs', () => {
    it.each(MERGE_COMMANDS)('Then %s refuses on diff.renames', async (_name, run) => {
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

describe('Given a malformed diff.renames followed by diff.renames set to true', () => {
  describe('When mergeRun runs', () => {
    it('Then the malformed first value refuses', async () => {
      // Arrange
      const ctx = await seededRepo();
      await appendConfig(ctx, `${REN}[diff]\n\trenames = true\n`);

      // Act
      const error = await catchTsgitError(() => mergeRun(ctx, { rev: 'side' }));

      // Assert
      expect(error.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'diff.renames' });
    });
  });
});

describe('Given a malformed driver key in a repository without a work tree', () => {
  describe('When mergeRun runs', () => {
    it('Then it refuses on the missing work tree', async () => {
      // Arrange
      const ctx = withoutWorkTree(await seededRepo());
      await appendConfig(ctx, DRV);

      // Act
      const error = await catchTsgitError(() => mergeRun(ctx, { rev: 'side' }));

      // Assert
      expect(error.data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'merge' });
    });
  });
});
