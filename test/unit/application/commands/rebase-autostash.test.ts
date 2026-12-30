import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { rebaseAbort, rebaseRun } from '../../../../src/application/commands/rebase.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { stage0Entry } from '../../../../src/application/primitives/internal/synthetic-index-entry.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { refusingWrite } from '../primitives/fixtures.js';
import { replaceIndexEntries, trackRaw } from './raw-name-before-removal-fixtures.js';

const AUTHOR = { name: 'Feat', email: 'feat@y', timestamp: 100, timezoneOffset: '+0000' };

const write = (ctx: Context, name: string, body: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, body);

const commitFile = async (ctx: Context, name: string, body = `${name}\n`): Promise<ObjectId> => {
  await write(ctx, name, body);
  await add(ctx, [name]);
  return (await commit(ctx, { message: name, author: AUTHOR })).id;
};

const stashRef = async (ctx: Context): Promise<string> =>
  (await getRefStore(ctx).resolveDirect('refs/stash' as RefName)).kind;

const ctxAppend = async (ctx: Context, config: string): Promise<void> => {
  await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode(config));
  invalidateConfigCache(ctx);
};

/** topic: base, f, t1; main: base, f, u1 (rewriting f when `upstreamTouchesF`). Then f is dirtied. */
const seed = async (
  opts: { upstreamTouchesF?: boolean; config?: string } = {},
): Promise<{
  ctx: Context;
  logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
}> => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const ctx = { ...createMemoryContext(), logger };
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode(`\n[user]\n\tname = Ada\n\temail = a@x\n${opts.config ?? ''}`),
  );
  await commitFile(ctx, 'base');
  await commitFile(ctx, 'f');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await commitFile(ctx, 't1');
  await checkout(ctx, { rev: 'main' });
  await commitFile(ctx, opts.upstreamTouchesF === true ? 'f' : 'u1', 'up\n');
  await checkout(ctx, { rev: 'topic' });
  await write(ctx, 'f', 'dirty\n');
  return { ctx, logger };
};

describe('rebaseRun with autostash', () => {
  describe('Given a dirty tree, When rebased with autostash', () => {
    it('Then the changes are stashed, the rebase runs and they come back', async () => {
      // Arrange
      const { ctx, logger } = await seed();
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', autostash: true });

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
      expect(await stashRef(ctx)).toBe('missing');
      expect(logger.info).toHaveBeenCalledWith('Applied autostash.');
    });
  });

  describe('Given a dirty tree, When rebased with autostash', () => {
    it('Then it announces the created autostash by its abbreviated id', async () => {
      // Arrange
      const { ctx, logger } = await seed();
      const sut = rebaseRun;

      // Act
      await sut(ctx, { upstream: 'main', autostash: true });

      // Assert
      expect(logger.info.mock.calls.map(([line]) => line)).toEqual([
        expect.stringMatching(/^Created autostash: [0-9a-f]{7}$/),
        'Applied autostash.',
      ]);
    });
  });

  describe('Given rebase.autostash, When rebased without the option', () => {
    it('Then the config stashes the tree', async () => {
      // Arrange
      const { ctx } = await seed({ config: '[rebase]\n\tautostash = true\n' });
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main' });

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
    });
  });

  describe('Given rebase.autostash, When rebased with autostash false', () => {
    it('Then the dirty tree refuses as without autostash', async () => {
      // Arrange
      const { ctx } = await seed({ config: '[rebase]\n\tautostash = true\n' });
      const sut = rebaseRun;
      let caught: TsgitError | undefined;

      // Act
      try {
        await sut(ctx, { upstream: 'main', autostash: false });
      } catch (err) {
        caught = err as TsgitError;
      }

      // Assert
      expect(caught?.data.code).toBe('WORKING_TREE_DIRTY');
    });
  });

  describe('Given the stashed changes conflict with the rebased branch, When rebased with autostash', () => {
    it('Then the rebase finishes, the conflict stays and the stash is stored', async () => {
      // Arrange
      const { ctx, logger } = await seed({ upstreamTouchesF: true });
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main', autostash: true });

      // Assert
      expect(result.kind).toBe('rebased');
      expect(await stashRef(ctx)).toBe('direct');
      const log = await readReflog(ctx, 'refs/stash' as RefName);
      expect(log.map((e) => e.message)).toEqual(['autostash']);
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toContain('<<<<<<<');
      expect(logger.warn).toHaveBeenCalledOnce();
    });
  });

  describe('Given a rebase that stops, When it is aborted', () => {
    it('Then the stop records the autostash and the abort applies it', async () => {
      // Arrange
      const { ctx } = await seed();
      await checkout(ctx, { rev: 'main', force: true });
      await commitFile(ctx, 't1', 'clash\n');
      await checkout(ctx, { rev: 'topic' });
      await write(ctx, 'f', 'dirty\n');
      const stopped = await rebaseRun(ctx, { upstream: 'main', autostash: true });
      const stash = (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/autostash`)).trim();
      const sut = rebaseAbort;

      // Act
      await sut(ctx);

      // Assert
      expect(stopped.kind).toBe('conflict');
      const obj = await readObject(ctx, stash as ObjectId);
      expect(obj.type === 'commit' && obj.data.message).toBe('On topic: autostash');
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
    });
  });

  describe('Given an untracked file where the onto checkout writes, When a run with autostash starts', () => {
    const RUNS: ReadonlyArray<readonly [string, Parameters<typeof rebaseRun>[1]]> = [
      ['a plain run', { upstream: 'main', autostash: true }],
      [
        'an interactive run',
        { upstream: 'main', autostash: true, interactive: [{ action: 'pick', oid: 'topic' }] },
      ],
    ];

    it.each(RUNS)(
      'Then %s refuses, re-applies the autostash and leaves no state',
      async (_run, input) => {
        // Arrange
        const { ctx, logger } = await seed();
        await write(ctx, 'u1', 'mine\n');
        const sut = rebaseRun;
        let caught: TsgitError | undefined;

        // Act
        try {
          await sut(ctx, input);
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: [],
          untracked: ['u1'],
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/u1`)).toBe('mine\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await stashRef(ctx)).toBe('missing');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe('ref: refs/heads/topic\n');
        expect(logger.info).toHaveBeenLastCalledWith('Applied autostash.');
      },
    );
  });

  describe('Given a tracked file whose name is not UTF-8, which the clean check cannot pair', () => {
    const RUNS: ReadonlyArray<readonly [string, Parameters<typeof rebaseRun>[1]]> = [
      ['a plain run', { upstream: 'main', autostash: true }],
      ['an interactive run', { upstream: 'main', autostash: true, interactive: [] }],
      ['an up-to-date run', { upstream: 'topic', autostash: true }],
    ];

    describe.each(RUNS)('When %s refuses', (_run, input) => {
      it('Then the stashed edit is back on disk', async () => {
        // Arrange
        const { ctx } = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'f\n');
        await trackRaw(ctx, ['r\uDCE9'], '');
        await commit(ctx, { message: 'raw', author: AUTHOR });
        await write(ctx, 'r\uDCE9', 'tracked');
        await write(ctx, 'f', 'dirty\n');
        const sut = rebaseRun;
        let caught: TsgitError | undefined;

        // Act
        try {
          await sut(ctx, input);
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data.code).toBe('WORKING_TREE_DIRTY');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
        expect(await stashRef(ctx)).toBe('missing');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });
  });

  describe('Given a state file that cannot be written', () => {
    describe('When rebased with autostash', () => {
      it('Then the same error comes out and the stashed edit is back on disk', async () => {
        // Arrange
        const { ctx } = await seed();
        const refusing = refusingWrite(ctx, 'rebase-merge/autostash');
        const sut = rebaseRun;
        let caught: TsgitError | undefined;

        // Act
        try {
          await sut(refusing, { upstream: 'main', autostash: true });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data.code).toBe('PERMISSION_DENIED');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
      });
    });
  });

  describe('Given a dirty tree and a basic diff key git cannot read', () => {
    const BROKEN_DIFF_KEYS = [
      { key: 'diff.x.textconv', config: '[diff "x"]\n\ttextconv\n', code: 'CONFIG_MISSING_VALUE' },
      {
        key: 'diff.renamelimit',
        config: '[diff]\n\trenameLimit = bogus\n',
        code: 'CONFIG_BAD_NUMERIC_VALUE',
      },
    ];
    const RUNS: ReadonlyArray<readonly [string, Parameters<typeof rebaseRun>[1]]> = [
      ['a plain run', { upstream: 'main', autostash: true }],
      ['an interactive run', { upstream: 'main', autostash: true, interactive: [] }],
      ['an up-to-date run', { upstream: 'topic', autostash: true }],
    ];

    const brokenDiffRepo = async (config: string) => {
      const seeded = await seed();
      await ctxAppend(seeded.ctx, config);
      return seeded;
    };

    describe.each(BROKEN_DIFF_KEYS)('When $key is broken', ({ key, config, code }) => {
      it.each(RUNS)(
        'Then %s refuses before stashing and leaves the tree dirty',
        async (_run, input) => {
          // Arrange
          const { ctx, logger } = await brokenDiffRepo(config);
          const headBefore = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
          const sut = rebaseRun;
          let caught: TsgitError | undefined;

          // Act
          try {
            await sut(ctx, input);
          } catch (err) {
            caught = err as TsgitError;
          }

          // Assert
          expect(caught?.data).toMatchObject({ code, key });
          expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
          expect(await stashRef(ctx)).toBe('missing');
          expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe(headBefore);
          expect(logger.info).not.toHaveBeenCalled();
        },
      );
    });
  });

  describe('Given a dirty tree, a gitlink and a .gitmodules key without a value', () => {
    describe('When rebased with autostash', () => {
      it('Then it refuses with the local change on the disk and no rebase state', async () => {
        // Arrange
        const { ctx } = await seed();
        await write(ctx, 'f', 'f\n');
        const { entries } = await readIndex(ctx);
        const gitlink = stage0Entry('s' as FilePath, 'a'.repeat(40) as ObjectId, FILE_MODE.GITLINK);
        await replaceIndexEntries(ctx, [...entries, gitlink]);
        await commitFile(ctx, '.gitmodules', '[submodule "sub"]\n\tpath = s\n\turl\n');
        await write(ctx, 'f', 'dirty\n');
        const sut = rebaseRun;
        let caught: TsgitError | undefined;

        // Act
        try {
          await sut(ctx, { upstream: 'main', autostash: true });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toMatchObject({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.sub.url',
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('dirty\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given a clean tree and a broken basic diff key', () => {
    describe('When rebased with autostash', () => {
      it('Then it refuses once work is due, before writing any rebase state', async () => {
        // Arrange
        const { ctx } = await seed();
        await write(ctx, 'f', 'f\n');
        await ctxAppend(ctx, '[diff "x"]\n\ttextconv\n');
        const sut = rebaseRun;
        let caught: TsgitError | undefined;

        // Act
        try {
          await sut(ctx, { upstream: 'main', autostash: true });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toMatchObject({
          code: 'CONFIG_MISSING_VALUE',
          key: 'diff.x.textconv',
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When an up-to-date branch is rebased with autostash', () => {
      it('Then it reports up to date', async () => {
        // Arrange
        const { ctx } = await seed();
        await write(ctx, 'f', 'f\n');
        await ctxAppend(ctx, '[diff "x"]\n\ttextconv\n');
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'topic', autostash: true });

        // Assert
        expect(result).toEqual({ kind: 'up-to-date' });
      });
    });
  });

  describe('Given f skip-worktree and edited and an upstream changing f, with nothing else dirty', () => {
    describe('When rebased with autostash', () => {
      it('Then it refuses before any write, leaving no rebase state, no stash and the edit in place', async () => {
        // Arrange
        const { ctx } = await seed({ upstreamTouchesF: true });
        await write(ctx, 'f', 'f\n');
        const lock = await acquireIndexLock(ctx);
        await lock.commit(
          (await readIndex(ctx)).entries.map((e) =>
            e.path === 'f' ? { ...e, flags: { ...e.flags, skipWorktree: true } } : e,
          ),
          'replace',
        );
        await write(ctx, 'f', 'LOCAL\n');
        const sut = rebaseRun;

        // Act
        const data = await sut(ctx, { upstream: 'main', autostash: true })
          .then(() => undefined)
          .catch((e: unknown) => (e as TsgitError).data);

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'], untracked: [] });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        expect(await stashRef(ctx)).toBe('missing');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('LOCAL\n');
        const flagged = (await readIndex(ctx)).entries.find((e) => e.path === 'f');
        expect(flagged?.flags.skipWorktree).toBe(true);
      });
    });
  });
});
