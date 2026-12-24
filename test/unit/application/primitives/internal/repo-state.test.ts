import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import * as configReadMod from '../../../../../src/application/primitives/config-read.js';
import {
  __resetConfigCacheForTests,
  invalidateConfigCache,
} from '../../../../../src/application/primitives/config-read.js';
import {
  assertEagerConfigValid,
  assertNoRefusingMarker,
  assertOperationalRepository,
  assertOperationalRepositoryWithCommandKeys,
  assertRepository,
  type MarkerGuardedCommand,
} from '../../../../../src/application/primitives/internal/repo-state.js';
import {
  updateConfigEntries,
  updateCoreConfig,
} from '../../../../../src/application/primitives/update-config.js';
import { permissionDenied, TsgitError } from '../../../../../src/domain/error.js';
import type { PendingOperation } from '../../../../../src/domain/sequencer/operation-labels.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileStat } from '../../../../../src/ports/file-system.js';
import { instrumentedContext, withNodeIdentity } from '../fixtures.js';

const headPath = (ctx: Context): string => `${ctx.layout.gitDir}/HEAD`;

/**
 * Count of `readlink`/`readUtf8` calls made against `path` specifically —
 * `assertRepository` also reads `.git/config` (via `assertDiscoveryBooleansValid`)
 * through the very same `readUtf8` method, so a bare total call count would
 * conflate the two files.
 */
const headReadCount = (
  path: string,
  readlinkSpy: { readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> } },
  readUtf8Spy: { readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> } },
): number =>
  [...readlinkSpy.mock.calls, ...readUtf8Spy.mock.calls].filter(([called]) => called === path)
    .length;

/** A seeded, memory-backed repository — `init` gives it a regular-file HEAD with valid content. */
const seededCtx = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  return ctx;
};

/** `ctx` with its layout stripped of a work tree, as a bare repository has none. */
const withoutWorkTree = (ctx: Context): Context => {
  const { workDir: _workDir, ...layout } = ctx.layout;
  return { ...ctx, layout: { ...layout, bare: true } };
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

/** Runs `thunk`, capturing ITS rejection whatever its type — unlike
 *  `catchTsgitError`, no `TsgitError` cast, so a plain injected `Error`
 *  (e.g. a simulated transient I/O fault) is returned as-is. */
const catchAnyError = async (thunk: () => Promise<unknown>): Promise<unknown> => {
  try {
    await thunk();
  } catch (err) {
    return err;
  }
  throw new Error('expected thunk to throw');
};

/** A refusal's data, or 'returned' when the thunk resolved. */
const catchOutcome = async (thunk: () => Promise<unknown>): Promise<unknown> => {
  try {
    await thunk();
  } catch (err) {
    if (err instanceof TsgitError) return err.data;
    throw err;
  }
  return 'returned';
};

const SOME_ID = `${'a'.repeat(40)}\n`;

const MARKER_FILES: Readonly<Record<PendingOperation, ReadonlyArray<string>>> = {
  merge: ['MERGE_HEAD'],
  'cherry-pick': ['CHERRY_PICK_HEAD'],
  revert: ['REVERT_HEAD'],
  rebase: ['rebase-merge/head-name'],
  am: ['rebase-apply/applying'],
};

const REFUSED_BY: Readonly<Record<MarkerGuardedCommand, ReadonlyArray<PendingOperation>>> = {
  merge: ['merge', 'cherry-pick'],
  pull: ['merge'],
  rebase: ['am', 'rebase'],
  replay: ['rebase'],
};

const plant = async (ctx: Context, operations: ReadonlyArray<PendingOperation>): Promise<void> => {
  for (const operation of operations)
    for (const file of MARKER_FILES[operation])
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${file}`, SOME_ID);
};

const COMMANDS = Object.keys(REFUSED_BY) as ReadonlyArray<MarkerGuardedCommand>;
const OPERATIONS = Object.keys(MARKER_FILES) as ReadonlyArray<PendingOperation>;
const SWEEP = COMMANDS.flatMap((command) =>
  OPERATIONS.map((operation) => ({
    command,
    operation,
    refused: REFUSED_BY[command].includes(operation),
  })),
);

describe('assertNoRefusingMarker', () => {
  describe.each(SWEEP)('Given $operation left its marker and the command is $command', (row) => {
    describe('When the command checks its markers', () => {
      it('Then it refuses exactly where the command checks that marker', async () => {
        // Arrange
        const ctx = await seededCtx();
        await plant(ctx, [row.operation]);
        const sut = assertNoRefusingMarker;

        // Act
        const outcome = await catchOutcome(() => sut(ctx, row.command));

        // Assert
        expect(outcome).toEqual(
          row.refused ? { code: 'OPERATION_IN_PROGRESS', operation: row.operation } : 'returned',
        );
      });
    });
  });

  describe('Given MERGE_HEAD and CHERRY_PICK_HEAD both exist', () => {
    describe('When merge checks its markers', () => {
      it('Then it names the merge', async () => {
        // Arrange
        const ctx = await seededCtx();
        await plant(ctx, ['merge', 'cherry-pick']);
        const sut = assertNoRefusingMarker;

        // Act
        const outcome = await catchOutcome(() => sut(ctx, 'merge'));

        // Assert
        expect(outcome).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'merge' });
      });
    });
  });

  describe('Given an am and a rebase-merge directory both exist', () => {
    describe('When rebase checks its markers', () => {
      it('Then it names the am', async () => {
        // Arrange
        const ctx = await seededCtx();
        await plant(ctx, ['am', 'rebase']);
        const sut = assertNoRefusingMarker;

        // Act
        const outcome = await catchOutcome(() => sut(ctx, 'rebase'));

        // Assert
        expect(outcome).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'am' });
      });
    });
  });

  describe.each(COMMANDS)('Given no marker exists and the command is %s', (command) => {
    describe('When the command checks its markers', () => {
      it('Then it returns', async () => {
        // Arrange
        const ctx = await seededCtx();
        const sut = assertNoRefusingMarker;

        // Act
        const outcome = await catchOutcome(() => sut(ctx, command));

        // Assert
        expect(outcome).toBe('returned');
      });
    });
  });

  describe.each(COMMANDS.filter((command) => REFUSED_BY[command].length === 0))(
    'Given a file system whose reads fail and the command is %s',
    (command) => {
      describe('When the command checks its markers', () => {
        it('Then it reads no marker and returns', async () => {
          // Arrange
          const base = await seededCtx();
          const failing: Context = {
            ...base,
            fs: { ...base.fs, exists: () => Promise.reject(new Error('read a marker')) },
          };
          const sut = assertNoRefusingMarker;

          // Act
          const outcome = await catchOutcome(() => sut(failing, command));

          // Assert
          expect(outcome).toBe('returned');
        });
      });
    },
  );
});

describe('primitives/internal/repo-state', () => {
  beforeEach(() => {
    __resetConfigCacheForTests();
  });

  describe('Given two commands on one Context', () => {
    describe('When both run assertOperationalRepository', () => {
      it('Then the eager config finders run once, not twice', async () => {
        // Arrange
        const ctx = await seededCtx();
        const spy = vi.spyOn(configReadMod, 'findFirstInvalidCompression');

        // Act
        await assertOperationalRepository(ctx);
        await assertOperationalRepository(ctx);

        // Assert
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
      });
    });
  });

  describe('Given a config write between two commands', () => {
    describe('When the second command runs assertOperationalRepository', () => {
      it('Then it still refuses on the newly-written bad boolean value', async () => {
        // Arrange
        const ctx = await seededCtx();
        await assertOperationalRepository(ctx);
        await updateCoreConfig(ctx, { sparseCheckout: 'bogus' });

        // Act
        const caught = await catchTsgitError(() => assertOperationalRepository(ctx));

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'core.sparsecheckout',
          value: 'bogus',
        });
      });
    });
  });

  describe('Given a diff.<drv>.binary write between two commands holding neither auto nor a valid boolean', () => {
    describe('When the second command runs assertOperationalRepository', () => {
      it('Then it resolves — git reads the key only in the verbs that load diff config', async () => {
        // Arrange
        const ctx = await seededCtx();
        await assertOperationalRepository(ctx);
        await updateConfigEntries(ctx, [
          { section: 'diff', subsection: 'MyDriver', key: 'binary', value: 'bogus' },
        ]);

        // Act
        const result = await assertOperationalRepository(ctx);

        // Assert
        expect(typeof result).toBe('string');
      });
    });
  });

  describe('Given a diff.<drv>.binary write between two commands holding "auto"', () => {
    describe('When the second command runs assertOperationalRepository', () => {
      it('Then it resolves — auto is the tristate literal, not a refusal', async () => {
        // Arrange
        const ctx = await seededCtx();
        await assertOperationalRepository(ctx);
        await updateConfigEntries(ctx, [
          { section: 'diff', subsection: 'MyDriver', key: 'binary', value: 'auto' },
        ]);

        // Act
        const result = await assertOperationalRepository(ctx);

        // Assert
        expect(typeof result).toBe('string');
      });
    });
  });

  describe('Given invalidateConfigCache is called directly (not through a primitives writer)', () => {
    describe('When the second command runs assertOperationalRepository', () => {
      it('Then the eager config finders run again — the gate-verdict memo dropped too', async () => {
        // Arrange — mirrors how the max-tree-depth/config-boolean interop
        // suites poison the config file directly and invalidate by hand.
        const ctx = await seededCtx();
        const spy = vi.spyOn(configReadMod, 'findFirstInvalidCompression');
        await assertOperationalRepository(ctx);
        invalidateConfigCache(ctx);

        // Act
        await assertOperationalRepository(ctx);

        // Assert
        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockRestore();
      });
    });
  });

  describe('Given a config write through a Context derived from the one already gate-checked (same session)', () => {
    describe('When the ORIGINAL Context runs assertOperationalRepository again', () => {
      it('Then it refuses on the newly-written bad value — the gate-verdict memo is session-keyed, not Context-keyed', async () => {
        // Arrange — the hazard this test pins: `gateVerdictCache` used to key
        // on `ctx` identity while the parse `cache` it is DERIVED FROM keys
        // on `ctx.session`. A write through a derived Context (same session,
        // different object — exactly the shape `updateCoreConfig` receives
        // here) would then refresh the shared parse cache while leaving the
        // ORIGINAL Context's own verdict entry stale, letting a
        // now-refusing repository keep passing through the original ctx.
        const ctx = await seededCtx();
        await assertOperationalRepository(ctx);
        const derived: Context = { ...ctx };
        expect(derived.session).toBe(ctx.session);
        await updateCoreConfig(derived, { sparseCheckout: 'bogus' });

        // Act
        const caught = await catchTsgitError(() => assertOperationalRepository(ctx));

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'core.sparsecheckout',
          value: 'bogus',
        });
      });
    });
  });

  describe('Given the gate-verdict compute rejects transiently on the first call', () => {
    describe('When assertOperationalRepository is called again', () => {
      it('Then the second call re-runs compute and succeeds — the rejection is never cached', async () => {
        // Arrange — simulates a transient EACCES/EIO/EMFILE surfacing from
        // one of the eager finders `computeGateVerdict` awaits.
        const ctx = await seededCtx();
        const spy = vi.spyOn(configReadMod, 'findFirstInvalidCompression');
        spy.mockImplementationOnce(() => {
          throw new Error('transient EACCES');
        });

        // Act
        const first = await catchAnyError(() => assertOperationalRepository(ctx));
        const second = await assertOperationalRepository(ctx);

        // Assert — the first call surfaces the transient failure; the memo
        // does not poison the session, so the second call re-runs compute
        // (mockImplementationOnce is spent) and resolves normally.
        expect(first).toBeInstanceOf(Error);
        expect((first as Error).message).toBe('transient EACCES');
        expect(typeof second).toBe('string');
        spy.mockRestore();
      });
    });
  });

  describe('Given HEAD is deleted between two commands', () => {
    describe('When the second command runs assertOperationalRepository', () => {
      it('Then it refuses NOT_A_REPOSITORY', async () => {
        // Arrange
        const ctx = await seededCtx();
        await assertOperationalRepository(ctx);
        await ctx.fs.rm(headPath(ctx));

        // Act
        const caught = await catchTsgitError(() => assertOperationalRepository(ctx));

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect(caught.data.code).toBe('NOT_A_REPOSITORY');
      });
    });
  });

  describe('Given a layout marked as an unsearchable bootstrap gitdir', () => {
    const markedCtx = async (): Promise<Context> => {
      const ctx = await seededCtx();
      return { ...ctx, layout: { ...ctx.layout, unsearchableGitDir: true } };
    };

    describe('When assertRepository runs', () => {
      it('Then it refuses NOT_A_REPOSITORY naming the work tree', async () => {
        // Arrange
        const ctx = await markedCtx();
        const sut = assertRepository;

        // Act
        const caught = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(caught.data).toEqual({ code: 'NOT_A_REPOSITORY', path: ctx.layout.workDir });
      });
    });

    describe('When assertOperationalRepository runs', () => {
      it('Then it refuses NOT_A_REPOSITORY naming the work tree', async () => {
        // Arrange
        const ctx = await markedCtx();
        const sut = assertOperationalRepository;

        // Act
        const caught = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(caught.data).toEqual({ code: 'NOT_A_REPOSITORY', path: ctx.layout.workDir });
      });
    });
  });

  describe('Given a layout discovery accepted (no marker)', () => {
    describe('When assertRepository runs', () => {
      it('Then it resolves without any searchability probe of refs or objects', async () => {
        // Arrange
        const ctx = await seededCtx();
        const statSpy = vi.spyOn(ctx.fs, 'stat');
        const sut = assertRepository;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toBe(ctx.layout.workDir);
        const probed = statSpy.mock.calls.map(([called]) => called);
        expect(probed).not.toContain(`${ctx.layout.gitDir}/refs`);
        expect(probed).not.toContain(`${ctx.layout.gitDir}/objects`);
      });
    });
  });

  describe('hasUsableHead behaviour matrix (observed through assertRepository)', () => {
    describe('Given a symlinked HEAD pointing at refs/heads/main', () => {
      describe('When assertRepository runs', () => {
        it('Then it resolves, using exactly one of readlink/readUtf8', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.rm(headPath(ctx));
          await ctx.fs.symlink('refs/heads/main', headPath(ctx));
          const readlinkSpy = vi.spyOn(ctx.fs, 'readlink');
          const readUtf8Spy = vi.spyOn(ctx.fs, 'readUtf8');

          // Act
          const result = await assertRepository(ctx);

          // Assert
          expect(result).toBe(ctx.layout.workDir);
          expect(headReadCount(headPath(ctx), readlinkSpy, readUtf8Spy)).toBe(1);
        });
      });
    });

    describe('Given a symlinked HEAD pointing elsewhere', () => {
      describe('When assertRepository runs', () => {
        it('Then it refuses NOT_A_REPOSITORY', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.rm(headPath(ctx));
          await ctx.fs.symlink('/etc/passwd', headPath(ctx));

          // Act
          const caught = await catchTsgitError(() => assertRepository(ctx));

          // Assert
          expect(caught.data.code).toBe('NOT_A_REPOSITORY');
        });
      });
    });

    describe('Given a dangling symlinked HEAD pointing at refs/heads/ghost', () => {
      describe('When assertRepository runs', () => {
        it('Then it resolves — judged by link text, not target existence', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.rm(headPath(ctx));
          await ctx.fs.symlink('refs/heads/ghost', headPath(ctx));

          // Act
          const result = await assertRepository(ctx);

          // Assert
          expect(result).toBe(ctx.layout.workDir);
        });
      });
    });

    describe('Given a regular-file HEAD with valid content', () => {
      describe('When assertRepository runs', () => {
        it('Then it resolves, using exactly one of readlink/readUtf8', async () => {
          // Arrange
          const ctx = await seededCtx();
          const readlinkSpy = vi.spyOn(ctx.fs, 'readlink');
          const readUtf8Spy = vi.spyOn(ctx.fs, 'readUtf8');

          // Act
          const result = await assertRepository(ctx);

          // Assert
          expect(result).toBe(ctx.layout.workDir);
          expect(headReadCount(headPath(ctx), readlinkSpy, readUtf8Spy)).toBe(1);
        });
      });
    });

    describe('Given a regular-file HEAD with invalid content', () => {
      describe('When assertRepository runs', () => {
        it('Then it refuses NOT_A_REPOSITORY', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.writeUtf8(headPath(ctx), 'not a valid head\n');

          // Act
          const caught = await catchTsgitError(() => assertRepository(ctx));

          // Assert
          expect(caught.data.code).toBe('NOT_A_REPOSITORY');
        });
      });
    });

    describe('Given an absent HEAD', () => {
      describe('When assertRepository runs', () => {
        it('Then it refuses NOT_A_REPOSITORY', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.rm(headPath(ctx));

          // Act
          const caught = await catchTsgitError(() => assertRepository(ctx));

          // Assert
          expect(caught.data.code).toBe('NOT_A_REPOSITORY');
        });
      });
    });

    describe('Given HEAD is unreadable (EACCES-equivalent, at the lstat probe)', () => {
      describe('When assertRepository runs', () => {
        it('Then it refuses NOT_A_REPOSITORY', async () => {
          // Arrange
          const base = await seededCtx();
          const target = headPath(base);
          const lstat = async (path: string): Promise<FileStat> => {
            if (path === target) throw permissionDenied(path);
            return base.fs.lstat(path);
          };
          const ctx: Context = { ...base, fs: { ...base.fs, lstat } };

          // Act
          const caught = await catchTsgitError(() => assertRepository(ctx));

          // Assert
          expect(caught.data.code).toBe('NOT_A_REPOSITORY');
        });
      });
    });

    describe('Given HEAD is a directory (EISDIR-equivalent)', () => {
      describe('When assertRepository runs', () => {
        it('Then it refuses NOT_A_REPOSITORY', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.rm(headPath(ctx));
          await ctx.fs.mkdir(headPath(ctx));

          // Act
          const caught = await catchTsgitError(() => assertRepository(ctx));

          // Assert
          expect(caught.data.code).toBe('NOT_A_REPOSITORY');
        });
      });
    });

    describe('Given a Node-shaped (ino !== 0) HEAD, unchanged since the first gate', () => {
      describe('When a second assertRepository runs on the same Context', () => {
        it('Then it resolves using lstat only — no readlink or readUtf8', async () => {
          // Arrange
          const base = await seededCtx();
          const { ctx: proxied } = withNodeIdentity(base, headPath(base));
          const { ctx, calls } = instrumentedContext(proxied);
          await assertRepository(ctx);
          const before = calls().length;

          // Act
          const result = await assertRepository(ctx);
          const duringSecondCall = calls().slice(before);

          // Assert
          expect(result).toBe(ctx.layout.workDir);
          expect(duringSecondCall.filter((c) => c.path === headPath(ctx))).toEqual([
            { method: 'lstat', path: headPath(ctx) },
          ]);
        });
      });
    });
  });

  describe('Given a bad core.autocrlf or core.safecrlf', () => {
    describe('When assertEagerConfigValid', () => {
      it.each([{ key: 'autocrlf' }, { key: 'safecrlf' }])(
        'Then core.$key = foo is refused with CONFIG_BAD_BOOLEAN_VALUE',
        async ({ key }) => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\t${key} = foo\n`);

          // Act
          const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          const data = caught.data as { code: string; key: string; value: string };
          expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
          expect(data.key).toBe(`core.${key}`);
          expect(data.value).toBe('foo');
        },
      );
    });
  });

  describe('Given core.filemode = bogus in local config', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE naming core.filemode', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tfileMode = bogus\n');

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'core.filemode',
          value: 'bogus',
          source: `${ctx.layout.gitDir}/config`,
        });
      });
    });
  });

  describe.each([
    ['valueless', '[core]\n\tfileMode\n'],
    ['false', '[core]\n\tfileMode = false\n'],
    ['0', '[core]\n\tfileMode = 0\n'],
  ])('Given core.filemode %s in local config', (_label, text) => {
    describe('When assertEagerConfigValid', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);

        // Act
        const result = assertEagerConfigValid(ctx);

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });

  describe('Given core.trustctime = bogus in local config', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE naming core.trustctime', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\ttrustCtime = bogus\n');

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'core.trustctime',
          value: 'bogus',
          source: `${ctx.layout.gitDir}/config`,
        });
      });
    });
  });

  describe.each([
    ['valueless', '[core]\n\ttrustCtime\n'],
    ['empty', '[core]\n\ttrustCtime =\n'],
    ['false', '[core]\n\ttrustCtime = false\n'],
  ])('Given core.trustctime %s in local config', (_label, text) => {
    describe('When assertEagerConfigValid', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);

        // Act
        const result = assertEagerConfigValid(ctx);

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });

  describe('Given core.quotepath = maybe in local config', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE naming core.quotepath', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tquotePath = maybe\n');
        const sut = assertEagerConfigValid;

        // Act
        const caught = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'core.quotepath',
          value: 'maybe',
          source: `${ctx.layout.gitDir}/config`,
        });
      });
    });
  });

  describe.each([
    ['valueless', '[core]\n\tquotePath\n'],
    ['false', '[core]\n\tquotePath = false\n'],
  ])('Given core.quotepath %s in local config', (_label, text) => {
    describe('When assertEagerConfigValid', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);
        const sut = assertEagerConfigValid;

        // Act
        const result = sut(ctx);

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });

  describe.each([
    ['bogus', 'bogus'],
    ['empty', ''],
  ])('Given core.checkstat with a %s value in local config', (_label, value) => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_INVALID_ENUM_VALUE naming core.checkstat and its line', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\tcheckStat = ${value}\n`);

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_INVALID_ENUM_VALUE',
          key: 'core.checkstat',
          value,
          source: `${ctx.layout.gitDir}/config`,
          line: 2,
        });
      });
    });
  });

  describe('Given core.checkstat valueless in local config', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_MISSING_VALUE naming core.checkstat and its line', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n	checkStat\n');

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_MISSING_VALUE',
          key: 'core.checkstat',
          source: `${ctx.layout.gitDir}/config`,
          line: 2,
        });
      });
    });
  });

  describe.each([
    ['Minimal', '[core]\n\tcheckStat = Minimal\n'],
    ['DEFAULT', '[core]\n\tcheckStat = DEFAULT\n'],
  ])('Given core.checkstat %s in local config', (_label, text) => {
    describe('When assertEagerConfigValid', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);

        // Act
        const result = assertEagerConfigValid(ctx);

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });

  describe('Given core.autocrlf = foo on line 3 and core.checkstat = bogus on line 2', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then the lower line wins', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n\tcheckStat = bogus\n\tautocrlf = foo\n',
        );

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect(caught.data).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', line: 2 });
      });
    });
  });

  describe('Given core.autocrlf = foo on line 3 and core.ignorecase = maybe on line 2', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then the lower line wins', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n\tignorecase = maybe\n\tautocrlf = foo\n',
        );

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect((caught.data as { key: string }).key).toBe('core.ignorecase');
      });
    });
  });

  describe('Given core.safecrlf = foo on line 2 and core.autocrlf = foo on line 3', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then the lower line wins', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n\tsafecrlf = foo\n\tautocrlf = foo\n',
        );

        // Act
        const caught = await catchTsgitError(() => assertEagerConfigValid(ctx));

        // Assert
        expect((caught.data as { key: string }).key).toBe('core.safecrlf');
      });
    });
  });

  describe('Given values every grammar accepts or ignores', () => {
    describe('When assertEagerConfigValid', () => {
      it.each([
        '[core]\n\teol = foo\n',
        '[core]\n\tautocrlf = input\n',
        '[core]\n\tautocrlf = INPUT\n\tsafecrlf = WARN\n',
        '[core]\n\tautocrlf\n\tsafecrlf\n\teol\n',
        '[core]\n\tautocrlf =\n\tsafecrlf =\n\teol =\n',
      ])('Then %j does not throw', async (config) => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);

        // Act
        const result = await assertEagerConfigValid(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe.each([
    ['2', 'out of range'],
    ['abc', 'invalid unit'],
  ])('Given core.abbrev = %s in local config', (value, reason) => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE naming core.abbrev', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\tabbrev = ${value}\n`);
        const sut = assertEagerConfigValid;

        // Act
        const result = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'core.abbrev',
          source: `${ctx.layout.gitDir}/config`,
          value,
          reason,
        });
      });
    });
  });

  describe('Given a valueless core.abbrev in local config', () => {
    describe('When assertEagerConfigValid', () => {
      it('Then it refuses with CONFIG_MISSING_VALUE naming core.abbrev and its line', async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tabbrev\n');
        const sut = assertEagerConfigValid;

        // Act
        const result = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'core.abbrev',
          source: `${ctx.layout.gitDir}/config`,
          line: 2,
        });
      });
    });
  });

  describe.each([
    { first: 'abbrev = 2', second: 'ignorecase = bogus', key: 'core.abbrev' },
    { first: 'ignorecase = bogus', second: 'abbrev = 2', key: 'core.ignorecase' },
  ])('Given core.$first on a line before core.$second', ({ first, second, key }) => {
    describe('When assertEagerConfigValid', () => {
      it(`Then ${key} is named`, async () => {
        // Arrange
        const ctx = await seededCtx();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\t${first}\n\t${second}\n`);
        const sut = assertEagerConfigValid;

        // Act
        const result = await catchTsgitError(() => sut(ctx));

        // Assert
        expect((result.data as { key: string }).key).toBe(key);
      });
    });
  });

  describe('assertOperationalRepositoryWithCommandKeys', () => {
    const CHECKOUT_KEYS = { section: 'checkout', keys: ['guess'], operation: 'checkout' };

    describe.each([
      { label: 'a bad checkout.guess', config: '[checkout]\n\tguess = bogus\n' },
      { label: 'a bad branch.autoSetupMerge', config: '[branch]\n\tautoSetupMerge = bogus\n' },
    ])('Given a repository without a work tree and $label', ({ config }) => {
      describe('When assertOperationalRepositoryWithCommandKeys', () => {
        it('Then it refuses the missing work tree before reading the config', async () => {
          // Arrange
          const seeded = await seededCtx();
          await seeded.fs.writeUtf8(`${seeded.layout.gitDir}/config`, config);
          const ctx = withoutWorkTree(seeded);
          const sut = assertOperationalRepositoryWithCommandKeys;

          // Act
          const caught = await catchTsgitError(() => sut(ctx, CHECKOUT_KEYS));

          // Assert
          expect(caught.data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'checkout' });
        });
      });
    });

    describe('Given a repository without a work tree and a bad core.bare', () => {
      describe('When assertOperationalRepositoryWithCommandKeys', () => {
        it('Then setup refuses core.bare before the work tree is required', async () => {
          // Arrange
          const seeded = await seededCtx();
          await seeded.fs.writeUtf8(`${seeded.layout.gitDir}/config`, '[core]\n\tbare = bogus\n');
          const ctx = withoutWorkTree(seeded);
          const sut = assertOperationalRepositoryWithCommandKeys;

          // Act
          const caught = await catchTsgitError(() => sut(ctx, CHECKOUT_KEYS));

          // Assert
          expect(caught.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'core.bare' });
        });
      });
    });

    describe('Given checkout.guess = bogus alone', () => {
      describe('When assertOperationalRepositoryWithCommandKeys', () => {
        it('Then it refuses the bad boolean with the key, value and source', async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[checkout]\n\tguess = bogus\n');
          const sut = assertOperationalRepositoryWithCommandKeys;

          // Act
          const caught = await catchTsgitError(() => sut(ctx, CHECKOUT_KEYS));

          // Assert
          expect(caught.data).toEqual({
            code: 'CONFIG_BAD_BOOLEAN_VALUE',
            key: 'checkout.guess',
            value: 'bogus',
            source: `${ctx.layout.gitDir}/config`,
          });
        });
      });
    });

    describe.each([
      {
        order: 'checkout.guess above branch.autoSetupMerge',
        config: '[checkout]\n\tguess = bogus\n[branch]\n\tautoSetupMerge = bogus\n',
        key: 'checkout.guess',
      },
      {
        order: 'branch.autoSetupMerge above checkout.guess',
        config: '[branch]\n\tautoSetupMerge = bogus\n[checkout]\n\tguess = bogus\n',
        key: 'branch.autosetupmerge',
      },
      {
        order: 'a bad checkout.guess overridden by a later true',
        config: '[checkout]\n\tguess = bogus\n\tguess = true\n',
        key: 'checkout.guess',
      },
      {
        order: 'a bad core.bare below a bad checkout.guess',
        config: '[checkout]\n\tguess = bogus\n[core]\n\tbare = bogus\n',
        key: 'core.bare',
      },
    ])('Given $order', ({ config, key }) => {
      describe('When assertOperationalRepositoryWithCommandKeys', () => {
        it(`Then it refuses ${key}`, async () => {
          // Arrange
          const ctx = await seededCtx();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
          const sut = assertOperationalRepositoryWithCommandKeys;

          // Act
          const caught = await catchTsgitError(() => sut(ctx, CHECKOUT_KEYS));

          // Assert
          expect(caught.data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key });
        });
      });
    });

    describe.each(['[checkout]\n\tguess\n', '[checkout]\n\tguess = false\n'])(
      'Given the config %j',
      (config) => {
        describe('When assertOperationalRepositoryWithCommandKeys', () => {
          it('Then it resolves the repository root', async () => {
            // Arrange
            const ctx = await seededCtx();
            await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
            const sut = assertOperationalRepositoryWithCommandKeys;

            // Act
            const result = await sut(ctx, CHECKOUT_KEYS);

            // Assert
            expect(result).toBe(ctx.layout.workDir);
          });
        });
      },
    );
  });
});
