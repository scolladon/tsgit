import { describe, expect, it } from 'vitest';
import { absorbGitDirs } from '../../../../src/application/commands/internal/submodule-absorb.js';
import { submoduleIgnores } from '../../../../src/application/commands/internal/submodule-state.js';
import { rm } from '../../../../src/application/commands/rm.js';
import {
  submoduleAdd,
  submoduleDeinit,
  submoduleInit,
  submoduleSync,
  submoduleUpdate,
} from '../../../../src/application/commands/submodule.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { createLeadingPathScanner } from '../../../../src/application/primitives/internal/symlinked-leading-path.js';
import { readBlob } from '../../../../src/application/primitives/read-blob.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { latin1Text } from '../../../../src/domain/objects/encoding.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { seedIndex } from './add-index-fixtures.js';
import { embedRepository, withSubmodule, workPath } from './submodule-fixtures.js';
import { buildSubmoduleRemote } from './submodule-network-fixture.js';

const RAW_NAME = 'caf\uDCE9';
/** The directory a lossy path would reach: the one of a submodule really named this way. */
const LOSSY_NAME = 'caf\uFFFD';
const REFUSAL = {
  code: 'UNSUPPORTED_OPERATION',
  operation: 'reach the git directory of a submodule',
  reason: 'the submodule name holds a byte that is not UTF-8',
};
const SUB_URL = 'https://remote.example/sub.git';
const SECTIONS =
  '# caf\xe9\n[submodule "caf\xe9"]\n\tpath = sub\n\turl = /u\xe9\n\tignore = all\n' +
  '[submodule "caf\xea"]\n\tpath = two\n\turl = /two\n';

const latin1Bytes = (text: string): Uint8Array =>
  Uint8Array.from(text, (char) => char.charCodeAt(0));

const modulesFile = (ctx: Context): string => workPath(ctx, '.gitmodules');
const configFile = (ctx: Context): string => `${ctx.layout.gitDir}/config`;
const bytesOf = async (ctx: Context, path: string): Promise<string> =>
  latin1Text(await ctx.fs.read(path));

const appendConfig = async (ctx: Context, latin1: string): Promise<void> => {
  const before = await bytesOf(ctx, configFile(ctx));
  await ctx.fs.write(configFile(ctx), latin1Bytes(`${before}${latin1}`));
  invalidateConfigCache(ctx);
};

/** A checked-out submodule at `sub`, which `.gitmodules` calls by a raw name. */
const withRawName = async (): Promise<Context> => {
  const { ctx } = await withSubmodule('sub', 'sub');
  await ctx.fs.write(modulesFile(ctx), latin1Bytes(SECTIONS));
  return ctx;
};

const refusalOf = async (run: Promise<unknown>): Promise<unknown> => {
  try {
    await run;
  } catch (error) {
    return (error as TsgitError).data;
  }
  return expect.unreachable('the raw name must be refused');
};

const lossyModuleExists = (ctx: Context): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/modules/${LOSSY_NAME}`);

describe('Given a .gitmodules that calls a submodule by a name that is not UTF-8', () => {
  describe('When it is registered', () => {
    it('Then the config section holds the bytes of the name and of the url', async () => {
      // Arrange
      const ctx = await withRawName();
      const sut = submoduleInit;

      // Act
      const result = await sut(ctx, { paths: ['sub'] });

      // Assert
      expect(result.entries).toEqual([
        { name: RAW_NAME, path: 'sub', url: '/u\uDCE9', registered: true },
      ]);
      expect(await bytesOf(ctx, configFile(ctx))).toContain(
        '[submodule "caf\xe9"]\n\tactive = true\n\turl = /u\xe9\n',
      );
    });
  });

  describe('When its ignore mode is asked', () => {
    it.each([
      { from: 'its own config section', config: '[submodule "caf\xe9"]\n\tignore = dirty\n' },
      {
        from: 'its own section, not the one a byte apart',
        config: '[submodule "caf\xea"]\n\tignore = none\n[submodule "caf\xe9"]\n\tignore = dirty\n',
      },
    ])('Then it comes from $from', async ({ config }) => {
      // Arrange
      const ctx = await withRawName();
      await appendConfig(ctx, config);
      const workDir = ctx.layout.workDir as string;
      const sut = submoduleIgnores;

      // Act
      const result = await sut(ctx, { workDir, entries: [] }, ['sub' as FilePath]);

      // Assert
      expect(result).toEqual(new Map([['sub', 'dirty']]));
    });

    it('Then the recorded .gitmodules names it as the working one does', async () => {
      // Arrange
      const ctx = await withRawName();
      await appendConfig(ctx, '[submodule "caf\xe9"]\n\tignore = dirty\n');
      await seedIndex(ctx, [{ path: '.gitmodules', text: '' }]);
      const id = await writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: latin1Bytes(SECTIONS),
      });
      const [staged] = (await readIndex(ctx)).entries;
      await ctx.fs.rm(modulesFile(ctx));
      const workDir = ctx.layout.workDir as string;
      const entries = staged === undefined ? [] : [{ ...staged, id }];
      const sut = submoduleIgnores;

      // Act
      const result = await sut(ctx, { workDir, entries }, ['sub' as FilePath]);

      // Assert
      expect(result).toEqual(new Map([['sub', 'dirty']]));
    });
  });

  describe('When it is deinitialised by force', () => {
    it('Then its config section goes and the one a byte apart stays', async () => {
      // Arrange
      const ctx = await withRawName();
      await appendConfig(
        ctx,
        '[submodule "caf\xe9"]\n\turl = /u\n[submodule "caf\xea"]\n\turl = /two\n',
      );
      const sut = submoduleDeinit;

      // Act
      const result = await sut(ctx, { paths: ['sub'], force: true });

      // Assert
      expect(result.entries).toMatchObject([{ name: RAW_NAME, cleared: true }]);
      const config = await bytesOf(ctx, configFile(ctx));
      expect(config).not.toContain('caf\xe9');
      expect(config).toContain('[submodule "caf\xea"]\n\turl = /two\n');
    });
  });

  describe('When another submodule leaves the work tree', () => {
    it('Then .gitmodules keeps every other byte, on disk and staged', async () => {
      // Arrange
      const ctx = await withRawName();
      const kept = SECTIONS.replace('path = two', 'path = three');
      await ctx.fs.write(
        modulesFile(ctx),
        latin1Bytes(kept.replace('path = sub', 'path = other') + GITMODULES_SUB),
      );
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      const result = await bytesOf(ctx, modulesFile(ctx));
      expect(result).toBe(kept.replace('path = sub', 'path = other'));
      expect(await stagedModules(ctx)).toBe(result);
    });
  });

  describe('When it leaves the work tree itself', () => {
    it('Then its own section goes and the one a byte apart stays', async () => {
      // Arrange
      const ctx = await withRawName();
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      const result = await bytesOf(ctx, modulesFile(ctx));
      expect(result).toBe('# caf\xe9\n[submodule "caf\xea"]\n\tpath = two\n\turl = /two\n');
    });
  });
});

const GITMODULES_SUB = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n';

const stagedModules = async (ctx: Context): Promise<string> => {
  const { entries } = await readIndex(ctx);
  const id = entries.find((entry) => entry.path === '.gitmodules')?.id as ObjectId;
  return latin1Text((await readBlob(ctx, id)).content);
};

describe('Given a checked-out submodule whose name has no path', () => {
  describe('When a command needs its git directory', () => {
    it.each([
      {
        command: 'deinit',
        run: (ctx: Context) => submoduleDeinit(ctx, { paths: ['sub'] }),
      },
      { command: 'sync', run: (ctx: Context) => submoduleSync(ctx, { paths: ['sub'] }) },
      { command: 'update', run: (ctx: Context) => submoduleUpdate(ctx, { paths: ['sub'] }) },
    ])('Then $command refuses and leaves the directory of a lossy name alone', async ({ run }) => {
      // Arrange
      const ctx = await withRawName();
      await appendConfig(ctx, '[submodule "caf\xe9"]\n\turl = /u\n');
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/modules/${LOSSY_NAME}/HEAD`, 'other\n');
      const sut = run;

      // Act
      const result = await refusalOf(sut(ctx));

      // Assert
      expect(result).toEqual(REFUSAL);
      expect(await ctx.fs.readdir(`${ctx.layout.gitDir}/modules/${LOSSY_NAME}`)).toHaveLength(1);
      expect(await ctx.fs.readUtf8(workPath(ctx, 'sub/u'))).toBe('u\n');
    });
  });

  describe('When its embedded repository is absorbed', () => {
    it('Then it refuses before anything moves', async () => {
      // Arrange
      const ctx = await withRawName();
      await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
      const rows = [{ name: RAW_NAME, path: 'sub' }];
      const sut = absorbGitDirs;

      // Act
      const result = await refusalOf(
        sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], rows),
      );

      // Assert
      expect(result).toEqual(REFUSAL);
      expect(await ctx.fs.exists(workPath(ctx, 'sub/.git/HEAD'))).toBe(true);
      expect(await lossyModuleExists(ctx)).toBe(false);
    });
  });

  describe('When its embedded repository has the lossy name of a repository above it', () => {
    it('Then the refusal is about its bytes, not about that repository', async () => {
      // Arrange
      const ctx = await withRawName();
      await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
      const above = `${ctx.layout.gitDir}/modules/${LOSSY_NAME}`;
      await ctx.fs.writeUtf8(`${above}/HEAD`, 'ref: refs/heads/main\n');
      await ctx.fs.mkdir(`${above}/objects`);
      await ctx.fs.mkdir(`${above}/refs`);
      const rows = [{ name: `${RAW_NAME}/in`, path: 'sub' }];
      const sut = absorbGitDirs;

      // Act
      const result = await refusalOf(
        sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], rows),
      );

      // Assert
      expect(result).toEqual(REFUSAL);
    });
  });
});

describe('Given a .gitmodules holding raw bytes and a submodule to add', () => {
  describe('When it is added', () => {
    it('Then every byte .gitmodules held stays, on disk and staged', async () => {
      // Arrange
      const { ctx: base } = await withSubmodule('sub', 'sub');
      const { transport } = await buildSubmoduleRemote(base, {
        branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
        head: 'main',
      });
      const ctx = { ...base, transport };
      await ctx.fs.write(modulesFile(ctx), latin1Bytes(`\xef\xbb\xbf${SECTIONS}`));
      const sut = submoduleAdd;

      // Act
      await sut(ctx, { url: SUB_URL, path: 'lib' });

      // Assert
      const result = await bytesOf(ctx, modulesFile(ctx));
      expect(result).toBe(
        `\xef\xbb\xbf${SECTIONS}[submodule "lib"]\n\tpath = lib\n\turl = ${SUB_URL}\n`,
      );
      expect(await stagedModules(ctx)).toBe(result);
    });
  });

  describe('When its name has no path', () => {
    it.each([
      { name: RAW_NAME, holding: 'an escaped byte' },
      { name: 'caf\uD800', holding: 'a lone surrogate' },
    ])('Then a name holding $holding is refused before anything is written', async ({ name }) => {
      // Arrange
      const { ctx } = await withSubmodule('sub', 'sub');
      const sut = submoduleAdd;

      // Act
      const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'lib', name }));

      // Assert
      expect(result).toEqual(REFUSAL);
      expect(await lossyModuleExists(ctx)).toBe(false);
      expect(await ctx.fs.exists(modulesFile(ctx))).toBe(false);
    });
  });
});
