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
import { deriveGitlinkContext } from '../../../../src/application/primitives/internal/submodule-context.js';
import { createLeadingPathScanner } from '../../../../src/application/primitives/internal/symlinked-leading-path.js';
import { readBlob } from '../../../../src/application/primitives/read-blob.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { latin1Text } from '../../../../src/domain/objects/encoding.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { withoutRawBytes } from '../primitives/fixtures.js';
import { seedIndex } from './add-index-fixtures.js';
import {
  advanceSubmodule,
  embedRepository,
  recordGitlink,
  withSubmodule,
  workPath,
} from './submodule-fixtures.js';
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

/** The memory file system, whose paths hold any byte. */
const asItIs = (ctx: Context): Context => ctx;

const refusalOf = async (run: Promise<unknown>): Promise<unknown> => {
  try {
    await run;
  } catch (error) {
    return (error as TsgitError).data;
  }
  return expect.unreachable('the raw name must be refused');
};

const workTreeNames = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await ctx.fs.readdir(ctx.layout.workDir as string)).map((entry) => entry.name);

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

const RAW_GITFILE = 'gitdir: ../.git/modules/caf\xe9\n';
const OTHER_HEAD = 'other\n';

const rawModule = (ctx: Context, file: string): string =>
  `${ctx.layout.gitDir}/modules/${RAW_NAME}/${file}`;

const lossyModule = (ctx: Context): string => `${ctx.layout.gitDir}/modules/${LOSSY_NAME}`;

/** Registers the raw name, and seeds the store of a submodule that really has the lossy one. */
const beside = async (ctx: Context, url: string): Promise<void> => {
  await appendConfig(ctx, `[submodule "caf\xe9"]\n\turl = ${url}\n`);
  await ctx.fs.writeUtf8(`${lossyModule(ctx)}/HEAD`, OTHER_HEAD);
};

/** A clean checkout at `sub` whose repository is under `modules` by its raw name. */
const withRawStore = async (): Promise<Context> => {
  const { ctx } = await withSubmodule('sub', RAW_NAME);
  await ctx.fs.write(modulesFile(ctx), latin1Bytes(SECTIONS));
  await ctx.fs.write(workPath(ctx, 'sub/.git'), latin1Bytes(RAW_GITFILE));
  await beside(ctx, '/u');
  return ctx;
};

/** A superproject that records a commit of the remote at `sub`, which nothing has cloned. */
const withRawPin = async (): Promise<Context> => {
  const { ctx } = await withSubmodule('sub', 'sub');
  const { transport, commits } = await buildSubmoduleRemote(ctx, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  await recordGitlink(ctx, 'sub', commits.get('main') as ObjectId);
  await ctx.fs.rmRecursive(workPath(ctx, 'sub'));
  await ctx.fs.rmRecursive(`${ctx.layout.gitDir}/modules/sub`);
  await ctx.fs.write(modulesFile(ctx), latin1Bytes(SECTIONS));
  await beside(ctx, SUB_URL);
  return { ...ctx, transport };
};

const expectLossyModuleUntouched = async (ctx: Context): Promise<void> => {
  expect(await ctx.fs.readdir(lossyModule(ctx))).toHaveLength(1);
  expect(await ctx.fs.readUtf8(`${lossyModule(ctx)}/HEAD`)).toBe(OTHER_HEAD);
};

describe('Given a submodule named by a raw byte beside one that has the lossy name', () => {
  describe('When it is updated from its own git directory', () => {
    it('Then HEAD is detached there', async () => {
      // Arrange
      const ctx = await withRawStore();
      const moduleDir = `${ctx.layout.gitDir}/modules/${RAW_NAME}`;
      await advanceSubmodule(ctx, deriveGitlinkContext(ctx, moduleDir, 'sub' as FilePath));
      const sut = submoduleUpdate;

      // Act
      const result = await sut(ctx, { paths: ['sub'] });

      // Assert
      expect(result.entries).toMatchObject([{ name: RAW_NAME, cloned: false, changed: true }]);
      expect(await ctx.fs.readUtf8(rawModule(ctx, 'HEAD'))).toBe(`${result.entries[0]?.id}\n`);
      await expectLossyModuleUntouched(ctx);
    });
  });

  describe('When it is updated for the first time', () => {
    it('Then the clone goes to its own git directory, which the .git file names by its bytes', async () => {
      // Arrange
      const ctx = await withRawPin();
      const sut = submoduleUpdate;

      // Act
      const result = await sut(ctx, { paths: ['sub'] });

      // Assert
      expect(result.entries).toMatchObject([{ name: RAW_NAME, cloned: true, changed: true }]);
      expect(await ctx.fs.readUtf8(rawModule(ctx, 'HEAD'))).toBe(`${result.entries[0]?.id}\n`);
      expect(await bytesOf(ctx, workPath(ctx, 'sub/.git'))).toBe(RAW_GITFILE);
      expect(await ctx.fs.readUtf8(workPath(ctx, 'sub/lib.txt'))).toBe('lib v1\n');
      await expectLossyModuleUntouched(ctx);
    });
  });

  describe('When its url is synced', () => {
    it('Then the config of its own git directory takes the url', async () => {
      // Arrange
      const ctx = await withRawStore();
      const sut = submoduleSync;

      // Act
      const result = await sut(ctx, { paths: ['sub'] });

      // Assert
      expect(result.entries).toMatchObject([{ name: RAW_NAME, syncedRemote: true }]);
      expect(await bytesOf(ctx, rawModule(ctx, 'config'))).toContain(
        '[remote "origin"]\n\turl = /u\xe9\n',
      );
      await expectLossyModuleUntouched(ctx);
    });
  });

  describe('When it is deinitialised', () => {
    it('Then its clean work tree goes and its own git directory stays', async () => {
      // Arrange
      const ctx = await withRawStore();
      const sut = submoduleDeinit;

      // Act
      const result = await sut(ctx, { paths: ['sub'] });

      // Assert
      expect(result.entries).toMatchObject([{ name: RAW_NAME, cleared: true }]);
      expect(await ctx.fs.readdir(workPath(ctx, 'sub'))).toEqual([]);
      expect(await ctx.fs.exists(rawModule(ctx, 'HEAD'))).toBe(true);
      await expectLossyModuleUntouched(ctx);
    });
  });

  describe('When its embedded repository is absorbed', () => {
    it('Then it moves to its own git directory, which the .git file names by its bytes', async () => {
      // Arrange
      const ctx = await withRawStore();
      await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/${RAW_NAME}`);
      const rows = [{ name: RAW_NAME, path: 'sub' }];
      const sut = absorbGitDirs;

      // Act
      await sut(ctx, createLeadingPathScanner(ctx), ['sub' as FilePath], rows);

      // Assert
      expect(await bytesOf(ctx, workPath(ctx, 'sub/.git'))).toBe(RAW_GITFILE);
      expect(await ctx.fs.exists(rawModule(ctx, 'HEAD'))).toBe(true);
      expect(await bytesOf(ctx, rawModule(ctx, 'config'))).toContain('\tworktree = ../../../sub\n');
      await expectLossyModuleUntouched(ctx);
    });
  });
});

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
      const ctx = withoutRawBytes(await withRawName());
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
      const ctx = withoutRawBytes(await withRawName());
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
      const ctx = withoutRawBytes(await withRawName());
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

  describe.each([
    { host: 'names the byte', arm: asItIs },
    { host: 'cannot name the byte', arm: withoutRawBytes },
  ])('When its path holds such a byte, on a host that $host', ({ arm }) => {
    it.each([
      { label: 'with a plain name', name: 'lib' },
      { label: 'named after it', name: undefined },
    ])('Then the path $label is refused before anything is written', async ({ name }) => {
      // Arrange
      const { ctx: base } = await withSubmodule('sub', 'sub');
      const ctx = arm(base);
      const namesBefore = await workTreeNames(ctx);
      const sut = submoduleAdd;

      // Act
      const result = await refusalOf(
        sut(ctx, { url: SUB_URL, path: RAW_NAME, ...(name !== undefined && { name }) }),
      );

      // Assert
      expect(result).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'submodule.add',
        reason: 'the path holds a byte that is not UTF-8',
      });
      expect(await workTreeNames(ctx)).toEqual(namesBefore);
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/lib`)).toBe(false);
    });
  });

  describe('When its name has no path', () => {
    it.each([
      { name: RAW_NAME, holding: 'an escaped byte', arm: withoutRawBytes },
      { name: 'caf\uD800', holding: 'a lone surrogate', arm: withoutRawBytes },
      { name: 'caf\uD800', holding: 'a lone surrogate, raw bytes allowed,', arm: asItIs },
    ])(
      'Then a name holding $holding is refused before anything is written',
      async ({ name, arm }) => {
        // Arrange
        const { ctx: base } = await withSubmodule('sub', 'sub');
        const ctx = arm(base);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'lib', name }));

        // Assert
        expect(result).toEqual(REFUSAL);
        expect(await lossyModuleExists(ctx)).toBe(false);
        expect(await ctx.fs.exists(modulesFile(ctx))).toBe(false);
      },
    );
  });
});
