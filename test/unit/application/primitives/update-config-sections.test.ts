import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import {
  __resetSectionsCacheForTests,
  getConfigValue,
} from '../../../../src/application/primitives/config-scoped-read.js';
import { assertOperationalRepository } from '../../../../src/application/primitives/internal/repo-state.js';
import {
  removeConfigSection,
  renameConfigSection,
} from '../../../../src/application/primitives/update-config-sections.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { Context } from '../../../../src/ports/context.js';
import { NO_WAIT } from '../config-lock-fixtures.js';

const configPath = (ctx: Context): string => `${ctx.layout.gitDir}/config`;

const seed = async (ctx: Context, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(configPath(ctx), content);
};

describe('primitives/update-config-sections', () => {
  beforeEach(() => {
    __resetConfigCacheForTests();
    __resetSectionsCacheForTests();
  });

  describe('Given a section cached by a scoped read', () => {
    describe('When renameConfigSection renames it', () => {
      it('Then a subsequent scoped read sees the section under its new name', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "old"]\n\turl = u\n');
        await getConfigValue({ ctx, key: 'remote.old.url', scope: 'local' });

        // Act
        await renameConfigSection({ ctx, oldName: 'remote.old', newName: 'remote.new' });

        // Assert
        const renamed = await getConfigValue({ ctx, key: 'remote.new.url', scope: 'local' });
        expect(renamed).toEqual({ key: 'remote.new.url', value: 'u', scope: 'local' });
      });
    });

    describe('When removeConfigSection removes it', () => {
      it('Then a subsequent scoped read no longer finds the removed key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n\turl = u\n');
        await getConfigValue({ ctx, key: 'remote.origin.url', scope: 'local' });

        // Act
        await removeConfigSection({ ctx, sectionName: 'remote.origin' });

        // Assert
        const result = await getConfigValue({ ctx, key: 'remote.origin.url', scope: 'local' });
        expect(result).toEqual({ key: 'remote.origin.url', value: undefined });
      });
    });
  });

  // Write-path symmetry: renameConfigSection calls invalidateConfigCache,
  // which also drops the operational gate-verdict memo (see config-read.ts's
  // memoizeGateVerdict) — so a section rename that flips an eager `[core]`
  // boolean is observed by a command already run once on the same Context,
  // not served a stale, pre-rename verdict.
  describe('Given the operational gate has run once on a Context', () => {
    describe('When renameConfigSection rewrites the `[core]` section under a bad boolean value', () => {
      it('Then the next assertOperationalRepository call observes the rewritten value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tbare = false\n[old]\n\tsparseCheckout = bogus\n');
        await ctx.fs.symlink('refs/heads/main', `${ctx.layout.gitDir}/HEAD`);
        await assertOperationalRepository(ctx);

        // Act — fold `[old]`'s bad boolean into `[core]` by renaming the section.
        await renameConfigSection({ ctx, oldName: 'old', newName: 'core' });
        let caught: unknown;
        try {
          await assertOperationalRepository(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toMatchObject({ data: { code: 'CONFIG_BAD_BOOLEAN_VALUE' } });
      });
    });
  });
});

describe('section surgery on a config that holds a byte outside UTF-8', () => {
  const HEAD_PART = '# caf\uDCE9\n[user]\n\tname = J\uDCE9\n';
  const RAW_SECTION = '[branch "caf\uDCE9"]\n\tremote = origin\n';

  describe('Given raw bytes outside the section named caf', () => {
    describe('When the section is changed', () => {
      it.each([
        {
          change: 'renamed',
          run: (ctx: Context) =>
            renameConfigSection({ ctx, oldName: 'branch.caf\uDCE9', newName: 'branch.other' }),
          expected: `${HEAD_PART}[branch "other"]\n\tremote = origin\n`,
        },
        {
          change: 'removed',
          run: (ctx: Context) => removeConfigSection({ ctx, sectionName: 'branch.caf\uDCE9' }),
          expected: HEAD_PART,
        },
      ])('Then the other bytes stay when it is $change', async ({ run, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.write(configPath(ctx), encodeEscaped(`${HEAD_PART}${RAW_SECTION}`));
        const sut = run;

        // Act
        await sut(ctx);

        // Assert
        const result = await ctx.fs.read(configPath(ctx));
        expect(result).toEqual(encodeEscaped(expected));
      });
    });
  });
});

describe('section surgery under a held lock', () => {
  const HELD = `${NO_WAIT}[user]\n\tname = Ada\n`;

  describe('Given a held config lock', () => {
    describe.each([
      {
        writer: 'renameConfigSection',
        sut: (ctx: Context) => renameConfigSection({ ctx, oldName: 'user', newName: 'author' }),
      },
      {
        writer: 'removeConfigSection',
        sut: (ctx: Context) => removeConfigSection({ ctx, sectionName: 'user' }),
      },
    ])('When $writer runs', ({ sut }) => {
      it('Then it refuses the locked config and leaves its bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, HELD);
        await ctx.fs.writeUtf8(`${configPath(ctx)}.lock`, '');

        // Act
        const result = await sut(ctx).catch((err: unknown) => (err as TsgitError).data);

        // Assert
        expect(result).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${configPath(ctx)}.lock`,
        });
        expect(await ctx.fs.readUtf8(configPath(ctx))).toBe(HELD);
      });
    });
  });
});

describe('section surgery on an absent section', () => {
  describe('Given no config file', () => {
    describe.each([
      {
        writer: 'renameConfigSection',
        sut: (ctx: Context) => renameConfigSection({ ctx, oldName: 'user', newName: 'author' }),
      },
      {
        writer: 'removeConfigSection',
        sut: (ctx: Context) => removeConfigSection({ ctx, sectionName: 'user' }),
      },
    ])('When $writer runs', ({ sut }) => {
      it('Then it creates the file empty and refuses the section', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(ctx.layout.gitDir);

        // Act
        const result = await sut(ctx).catch((err: unknown) => (err as TsgitError).data);

        // Assert
        expect(result).toEqual({ code: 'CONFIG_SECTION_NOT_FOUND', name: 'user', scope: 'local' });
        expect(await ctx.fs.readUtf8(configPath(ctx))).toBe('');
      });
    });
  });
});
