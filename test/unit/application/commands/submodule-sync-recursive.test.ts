import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { submoduleSync } from '../../../../src/application/commands/submodule.js';
import { readConfig } from '../../../../src/application/primitives/config-read.js';
import { deriveGitlinkContext } from '../../../../src/application/primitives/internal/submodule-context.js';
import { FILE_MODE, type FilePath } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { seedIndex } from './add-index-fixtures.js';

const SUPER_OLD = 'https://old.example/lib.git';
const SUPER_NEW = 'https://new.example/lib.git';
const INNER_OLD = 'https://old.example/inner.git';
const INNER_NEW = 'https://new.example/inner.git';

/**
 * Seed a two-level superproject: `lib` is checked out and itself has a checked-out
 * `inner` submodule. `.gitmodules` carries the NEW urls; config carries the OLD
 * ones — so a sync re-points them, and a recursive sync re-points the nested one.
 */
const seedRepository = async (ctx: Context, dir: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${dir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.mkdir(`${dir}/objects`);
  await ctx.fs.mkdir(`${dir}/refs`);
};

const gitlinkAt = (path: string) => ({ path, text: path, mode: FILE_MODE.GITLINK });

const seedNested = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  const { gitDir, workDir } = ctx.layout;
  await ctx.fs.writeUtf8(`${gitDir}/HEAD`, 'ref: refs/heads/main\n');
  // Superproject: lib registered (config OLD), .gitmodules NEW.
  await ctx.fs.writeUtf8(
    `${workDir}/.gitmodules`,
    `[submodule "lib"]\n\tpath = lib\n\turl = ${SUPER_NEW}\n`,
  );
  await ctx.fs.writeUtf8(
    `${gitDir}/config`,
    `[submodule "lib"]\n\turl = ${SUPER_OLD}\n\tactive = true\n`,
  );
  // lib checked out: its absorbed gitdir + remote + nested submodule.
  await seedIndex(ctx, [gitlinkAt('lib')]);
  await ctx.fs.writeUtf8(`${workDir}/lib/.git`, 'gitdir: ../.git/modules/lib\n');
  await seedRepository(ctx, `${gitDir}/modules/lib`);
  const lib = deriveGitlinkContext(ctx, `${gitDir}/modules/lib`, 'lib' as FilePath);
  await seedIndex(lib, [gitlinkAt('inner')]);
  await ctx.fs.writeUtf8(
    `${gitDir}/modules/lib/config`,
    `[remote "origin"]\n\turl = ${SUPER_OLD}\n[submodule "inner"]\n\turl = ${INNER_OLD}\n\tactive = true\n`,
  );
  await ctx.fs.writeUtf8(
    `${workDir}/lib/.gitmodules`,
    `[submodule "inner"]\n\tpath = inner\n\turl = ${INNER_NEW}\n`,
  );
  // inner checked out under lib's absorbed gitdir.
  await ctx.fs.writeUtf8(
    `${workDir}/lib/inner/.git`,
    'gitdir: ../../.git/modules/lib/modules/inner\n',
  );
  await seedRepository(ctx, `${gitDir}/modules/lib/modules/inner`);
  await ctx.fs.writeUtf8(
    `${gitDir}/modules/lib/modules/inner/config`,
    `[remote "origin"]\n\turl = ${INNER_OLD}\n`,
  );
  return ctx;
};

const innerUrlOf = async (ctx: Context): Promise<string | undefined> => {
  const text = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/lib/config`);
  return text.match(/\[submodule "inner"\][\s\S]*?url = (\S+)/)?.[1];
};

describe('Given a two-level submodule tree', () => {
  describe('When sync runs without recursion', () => {
    it('Then it re-points the top level only, leaving the nested submodule untouched', async () => {
      // Arrange
      const ctx = await seedNested();
      // Act
      await submoduleSync(ctx);
      // Assert
      const config = await readConfig(ctx);
      expect(config.submodule?.get('lib')?.url).toBe(SUPER_NEW);
      expect(await innerUrlOf(ctx)).toBe(INNER_OLD);
    });
  });

  describe('When sync runs with recursion', () => {
    it('Then it descends and re-points the nested submodule too', async () => {
      // Arrange
      const ctx = await seedNested();
      // Act
      await submoduleSync(ctx, { recursive: true });
      // Assert — top level re-pointed
      const config = await readConfig(ctx);
      expect(config.submodule?.get('lib')?.url).toBe(SUPER_NEW);
      // lib's own remote.origin.url re-pointed
      const libConfig = await ctx_text(ctx, 'modules/lib/config');
      expect(libConfig).toContain(`url = ${SUPER_NEW}`);
      // nested inner re-pointed in lib's config + inner's own remote
      expect(await innerUrlOf(ctx)).toBe(INNER_NEW);
      const innerConfig = await ctx_text(ctx, 'modules/lib/modules/inner/config');
      expect(innerConfig).toContain(`url = ${INNER_NEW}`);
    });
  });
});

const THIRD = 'https://third.example/inner.git';

describe('Given a two-level submodule tree and a path filter', () => {
  describe('When sync runs with recursion', () => {
    it('Then the nested level is synced whole', async () => {
      // Arrange
      const ctx = await seedNested();

      // Act
      await submoduleSync(ctx, { paths: ['lib'], recursive: true });

      // Assert
      expect(await innerUrlOf(ctx)).toBe(INNER_NEW);
    });
  });
});

describe('Given a later submodule whose .git is garbage', () => {
  describe('When sync runs with recursion', () => {
    it('Then the earlier one is synced down to its nested level before the refusal', async () => {
      // Arrange
      const ctx = await seedNested();
      const { gitDir, workDir } = ctx.layout;
      await seedIndex(ctx, [gitlinkAt('lib'), gitlinkAt('zed')]);
      await ctx.fs.writeUtf8(
        `${workDir}/.gitmodules`,
        `[submodule "lib"]\n\tpath = lib\n\turl = ${SUPER_NEW}\n[submodule "zed"]\n\tpath = zed\n\turl = ${SUPER_NEW}\n`,
      );
      await ctx.fs.writeUtf8(
        `${gitDir}/config`,
        `[submodule "lib"]\n\turl = ${SUPER_OLD}\n[submodule "zed"]\n\turl = ${SUPER_OLD}\n`,
      );
      await ctx.fs.writeUtf8(`${workDir}/zed/.git`, 'garbage\n');

      // Act
      const result = await submoduleSync(ctx, { recursive: true }).catch((error) => error.data);

      // Assert
      expect(result).toEqual({ code: 'NOT_A_REPOSITORY', path: 'zed/.git' });
      expect(await innerUrlOf(ctx)).toBe(INNER_NEW);
    });
  });
});

describe('Given a nested submodule whose .git leads to a repository already visited', () => {
  describe('When sync runs with recursion', () => {
    it('Then it is not entered twice', async () => {
      // Arrange
      const ctx = await seedNested();
      const { workDir } = ctx.layout;
      await ctx.fs.writeUtf8(`${workDir}/lib/inner/.git`, 'gitdir: ../../.git/modules/lib\n');
      await ctx.fs.writeUtf8(
        `${workDir}/lib/inner/.gitmodules`,
        `[submodule "inner"]\n\tpath = inner\n\turl = ${THIRD}\n`,
      );

      // Act
      await submoduleSync(ctx, { recursive: true });

      // Assert
      expect(await innerUrlOf(ctx)).toBe(INNER_NEW);
    });
  });
});

/** Check `deep` out inside `inner`, registered with the old url there. */
const seedThirdLevel = async (ctx: Context): Promise<string> => {
  const { gitDir, workDir } = ctx.layout;
  const innerDir = `${gitDir}/modules/lib/modules/inner`;
  const inner = deriveGitlinkContext(ctx, innerDir, 'lib/inner' as FilePath);
  await seedIndex(inner, [gitlinkAt('deep')]);
  await ctx.fs.writeUtf8(
    `${workDir}/lib/inner/.gitmodules`,
    `[submodule "deep"]\n\tpath = deep\n\turl = ${THIRD}\n`,
  );
  await ctx.fs.writeUtf8(`${innerDir}/config`, `[submodule "deep"]\n\turl = ${INNER_OLD}\n`);
  return `${innerDir}/config`;
};

describe('Given a three-level submodule tree', () => {
  describe('When sync runs with recursion', () => {
    it('Then the third level is synced too', async () => {
      // Arrange
      const ctx = await seedNested();
      const innerConfig = await seedThirdLevel(ctx);

      // Act
      await submoduleSync(ctx, { recursive: true });

      // Assert
      expect(await ctx.fs.readUtf8(innerConfig)).toBe(
        `[submodule "deep"]\n\turl = ${THIRD}\n[remote "origin"]\n\turl = ${INNER_NEW}\n`,
      );
    });
  });
});

const ctx_text = (ctx: Context, rel: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/${rel}`);

describe('Given a deactivated submodule holding a nested one', () => {
  describe('When sync runs with recursion', () => {
    it('Then neither level is synced', async () => {
      // Arrange
      const ctx = await seedNested();
      const config = `[submodule "lib"]\n\turl = ${SUPER_OLD}\n\tactive = false\n`;
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
      const sut = submoduleSync;

      // Act
      const result = await sut(ctx, { recursive: true });

      // Assert
      expect(result.entries).toEqual([]);
      expect(await innerUrlOf(ctx)).toBe(INNER_OLD);
    });
  });
});

/** `lib` is active by pattern alone, so its section is new to the superproject's config. */
const withoutOwnSection = async (ctx: Context): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[submodule]\n\tactive = lib\n');
  await seedRepository(ctx, ctx.layout.gitDir);
};

describe('Given a submodule of its own, then one whose .git file leads to the superproject', () => {
  describe('When sync runs', () => {
    it('Then the url of the second is written before that of the remote', async () => {
      // Arrange
      const ctx = await seedNested();
      const { gitDir, workDir } = ctx.layout;
      await withoutOwnSection(ctx);
      await ctx.fs.writeUtf8(`${gitDir}/config`, '[submodule]\n\tactive = .\n');
      await seedIndex(ctx, [gitlinkAt('lib'), gitlinkAt('zed')]);
      const rows = ['lib', 'zed'].map(
        (name) => `[submodule "${name}"]\n\tpath = ${name}\n\turl = ${SUPER_NEW}\n`,
      );
      await ctx.fs.writeUtf8(`${workDir}/.gitmodules`, rows.join(''));
      await ctx.fs.writeUtf8(`${workDir}/zed/.git`, 'gitdir: ../.git\n');
      const sut = submoduleSync;

      // Act
      await sut(ctx);

      // Assert
      expect(await ctx_text(ctx, 'config')).toBe(
        `[submodule]\n\tactive = .\n[submodule "lib"]\n\turl = ${SUPER_NEW}\n[submodule "zed"]\n\turl = ${SUPER_NEW}\n[remote "origin"]\n\turl = ${SUPER_NEW}\n`,
      );
    });
  });
});

describe('Given a submodule whose .git file leads to the superproject', () => {
  describe.each([
    { how: 'without recursion', opts: {}, at: 'lib', gitfile: 'gitdir: ../.git\n', url: SUPER_NEW },
    {
      how: 'with recursion, the submodule a nested one',
      opts: { recursive: true },
      at: 'lib/inner',
      gitfile: 'gitdir: ../../.git\n',
      url: INNER_NEW,
    },
  ])('When sync runs $how', ({ opts, at, gitfile, url }) => {
    it('Then the url of the superproject is written before that of the remote', async () => {
      // Arrange
      const ctx = await seedNested();
      await withoutOwnSection(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${at}/.git`, gitfile);
      const sut = submoduleSync;

      // Act
      await sut(ctx, opts);

      // Assert
      expect(await ctx_text(ctx, 'config')).toBe(
        `[submodule]\n\tactive = lib\n[submodule "lib"]\n\turl = ${SUPER_NEW}\n[remote "origin"]\n\turl = ${url}\n`,
      );
    });
  });
});
