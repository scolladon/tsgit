import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { submoduleAdd } from '../../../../src/application/commands/submodule.js';
import { readConfig } from '../../../../src/application/primitives/config-read.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { type IndexEntry, STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import type { HttpTransport } from '../../../../src/ports/http-transport.js';
import { buildSeededContext } from '../primitives/fixtures.js';
import { asBareContext } from './fixtures.js';
import { buildSubmoduleRemote } from './submodule-network-fixture.js';

const ENCODER = new TextEncoder();
const SUB_URL = 'https://remote.example/sub.git';
const IDENTITY = {
  name: 'Super',
  email: 'super@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;

const withTransport = (ctx: Context, transport: HttpTransport): Context => ({ ...ctx, transport });

const indexEntry = (path: string, id: ObjectId): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: STAGE0_FLAGS,
  path: path as FilePath,
});

/** Seed a superproject (one committed README) and attach the submodule remote. */
const seedSuper = async (
  opts: { readonly head?: string; readonly remoteObjectFormat?: 'sha256' } = {},
): Promise<{ ctx: Context; remote: Awaited<ReturnType<typeof buildSubmoduleRemote>> }> => {
  const base = await buildSeededContext();
  // The superproject is always SHA-1 here; `remoteObjectFormat` gives the
  // remote a genuinely different algorithm — pack and advertisement both.
  const remoteCtx =
    opts.remoteObjectFormat === undefined ? base : createMemoryContext({ algorithm: 'sha256' });
  const remote = await buildSubmoduleRemote(remoteCtx, {
    branches: [
      { name: 'main', file: 'lib.txt', content: 'lib v1\n' },
      { name: 'dev', file: 'lib.txt', content: 'lib dev\n' },
    ],
    head: opts.head ?? 'main',
    ...(opts.remoteObjectFormat !== undefined ? { objectFormat: opts.remoteObjectFormat } : {}),
  });
  const blob = (await writeObject(base, {
    type: 'blob',
    id: '' as ObjectId,
    content: ENCODER.encode('root\n'),
  })) as ObjectId;
  const tree = await writeTree(base, [treeEntry(FILE_MODE.REGULAR, 'README' as FilePath, blob)]);
  const commit = (await writeObject(base, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree,
      parents: [],
      author: IDENTITY,
      committer: IDENTITY,
      message: 'init',
      extraHeaders: [],
    },
  })) as ObjectId;
  await base.fs.writeUtf8(`${base.layout.gitDir}/refs/heads/main`, `${commit}\n`);
  await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  const lock = await acquireIndexLock(base);
  await lock.commit([indexEntry('README', blob)], 'update');
  return { ctx: withTransport(base, remote.transport), remote };
};

describe('Given a superproject and a submodule remote', () => {
  describe('When add clones a new submodule (default branch)', () => {
    it('Then it writes .gitmodules with path then raw url', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' });
      // Assert
      const gitmodules = await ctx.fs.readUtf8(`${ctx.layout.workDir}/.gitmodules`);
      expect(gitmodules).toBe(`[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = ${SUB_URL}\n`);
    });

    it('Then it registers the resolved url then active in .git/config', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' });
      // Assert
      const config = await readConfig(ctx);
      expect(config.submodule?.get('libs/sub')?.url).toBe(SUB_URL);
      const raw = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);
      expect(raw).toContain('[submodule "libs/sub"]');
      const section = raw.slice(raw.indexOf('[submodule "libs/sub"]'));
      expect(section.indexOf('url =')).toBeLessThan(section.indexOf('active ='));
      expect(section).toContain('active = true');
    });

    it('Then it stages the gitlink and the .gitmodules blob in the super index', async () => {
      // Arrange
      const { ctx, remote } = await seedSuper();
      // Act
      const result = await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' });
      // Assert
      const index = await readIndex(ctx);
      const gitlink = index.entries.find((e) => e.path === 'libs/sub');
      expect(gitlink?.mode).toBe(FILE_MODE.GITLINK);
      expect(gitlink?.id).toBe(remote.commits.get('main'));
      expect(result.id).toBe(remote.commits.get('main'));
      expect(index.entries.some((e) => e.path === '.gitmodules')).toBe(true);
    });

    it('Then it writes the absorbed module layout (core.worktree + gitfile + HEAD)', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' });
      // Assert
      const moduleConfig = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/libs/sub/config`);
      expect(moduleConfig).toContain('worktree = ../../../../libs/sub');
      const gitfile = await ctx.fs.readUtf8(`${ctx.layout.workDir}/libs/sub/.git`);
      expect(gitfile).toBe('gitdir: ../../.git/modules/libs/sub\n');
      const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/libs/sub/HEAD`);
      expect(head).toBe('ref: refs/heads/main\n');
    });

    it('Then it materialises the submodule working tree on the remote-head branch', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      const result = await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' });
      // Assert
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/libs/sub/lib.txt`)).toBe('lib v1\n');
      expect(result.branch).toBe('main');
      expect(result.name).toBe('libs/sub');
      expect(result.url).toBe(SUB_URL);
    });
  });

  const expectRefusal = async (promise: Promise<unknown>, code: string): Promise<TsgitError> => {
    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TsgitError);
    expect((caught as TsgitError).data.code).toBe(code);
    return caught as TsgitError;
  };

  describe('When add is given an option that fails validation', () => {
    it.each([
      {
        label: 'an unsafe name',
        opts: { url: SUB_URL, path: 'libs/sub', name: '../escape' },
        option: 'submodule.add.name',
        reasonContains: "unsafe name '../escape'",
        checksNoModulesDir: true,
      },
      {
        label: 'an unsafe path (with a safe name, isolating the path guard)',
        opts: { url: SUB_URL, path: '../escape', name: 'safe' },
        option: 'submodule.add.path',
        reasonContains: "unsafe path '../escape'",
        checksNoModulesDir: false,
      },
      {
        label: 'an empty url',
        opts: { url: '', path: 'libs/sub' },
        option: 'submodule.add',
        reasonContains: 'url must not be empty',
        checksNoModulesDir: false,
      },
      {
        label: 'an empty path',
        opts: { url: SUB_URL, path: '' },
        option: 'submodule.add',
        reasonContains: 'path must not be empty',
        checksNoModulesDir: false,
      },
    ])(
      'Then it refuses with INVALID_OPTION on $label',
      async ({ opts, option, reasonContains, checksNoModulesDir }) => {
        // Arrange
        const { ctx } = await seedSuper();

        // Act
        const error = await expectRefusal(submoduleAdd(ctx, opts), 'INVALID_OPTION');

        // Assert
        expect(error.data).toMatchObject({
          option,
          reason: expect.stringContaining(reasonContains),
        });
        if (checksNoModulesDir) {
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
        }
      },
    );
  });

  describe('When the path is already tracked in the index', () => {
    it('Then it refuses with SUBMODULE_PATH_EXISTS before cloning', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      let caught: unknown;
      try {
        await submoduleAdd(ctx, { url: SUB_URL, path: 'README' });
      } catch (err) {
        caught = err;
      }
      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data.code).toBe('SUBMODULE_PATH_EXISTS');
      expect((caught as TsgitError).data).toMatchObject({ path: 'README' });
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });
  });

  describe('When add is given an unsafe branch name', () => {
    it('Then it refuses with INVALID_REF before cloning (no ref-path traversal)', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      await expectRefusal(
        submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub', branch: '../../evil' }),
        'INVALID_REF',
      );
      // Assert
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });
  });

  describe('When add tracks a named branch (-b)', () => {
    it('Then .gitmodules records branch after path and url', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub', branch: 'dev' });
      // Assert
      const gitmodules = await ctx.fs.readUtf8(`${ctx.layout.workDir}/.gitmodules`);
      expect(gitmodules).toBe(
        `[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = ${SUB_URL}\n\tbranch = dev\n`,
      );
    });

    it('Then the submodule is checked out on the named branch at its commit', async () => {
      // Arrange
      const { ctx, remote } = await seedSuper();
      // Act
      const result = await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub', branch: 'dev' });
      // Assert
      const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/libs/sub/HEAD`);
      expect(head).toBe('ref: refs/heads/dev\n');
      expect(result.branch).toBe('dev');
      expect(result.id).toBe(remote.commits.get('dev'));
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/libs/sub/lib.txt`)).toBe('lib dev\n');
    });

    it('Then the checkout is forced over an untracked file already in the path', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/libs/sub/lib.txt`, 'local\n');
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub', branch: 'dev' });
      // Assert
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/libs/sub/lib.txt`)).toBe('lib dev\n');
    });

    it('Then the module keeps both local branches with the tracking-branch reflog', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      const moduleDir = `${ctx.layout.gitDir}/modules/libs/sub`;
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub', branch: 'dev' });
      // Assert
      expect(await ctx.fs.exists(`${moduleDir}/refs/heads/main`)).toBe(true);
      expect(await ctx.fs.exists(`${moduleDir}/refs/heads/dev`)).toBe(true);
      const devReflog = await ctx.fs.readUtf8(`${moduleDir}/logs/refs/heads/dev`);
      expect(devReflog).toContain('branch: Created from origin/dev');
      const headReflog = await ctx.fs.readUtf8(`${moduleDir}/logs/HEAD`);
      expect(headReflog).toContain('checkout: moving from main to dev');
    });

    it('Then it records the tracking config (branch.dev.remote=origin, merge=refs/heads/dev)', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub', branch: 'dev' });
      // Assert — the checkout -b step writes remote then merge under [branch "dev"]
      const moduleConfig = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/libs/sub/config`);
      expect(moduleConfig).toContain(
        '[branch "dev"]\n\tremote = origin\n\tmerge = refs/heads/dev\n',
      );
    });
  });

  describe('When the index holds several entries and the target path is tracked', () => {
    it('Then it still refuses with SUBMODULE_PATH_EXISTS (any match, not all)', async () => {
      // Arrange — a >1-entry index whose target is one of several paths
      const { ctx } = await seedSuper();
      const oid = 'a'.repeat(40) as ObjectId;
      const lock = await acquireIndexLock(ctx);
      await lock.commit([indexEntry('README', oid), indexEntry('docs.txt', oid)], 'update');

      // Act
      const error = await expectRefusal(
        submoduleAdd(ctx, { url: SUB_URL, path: 'README' }),
        'SUBMODULE_PATH_EXISTS',
      );

      // Assert
      expect(error.data).toMatchObject({ path: 'README' });
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });
  });

  describe('When the index holds a UTF-8 path and a lossy path with the same decoded view', () => {
    it('Then the written index still holds both beside the gitlink and .gitmodules', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      const oid = 'a'.repeat(40) as ObjectId;
      const view = '\uFFFD.txt';
      const bytes = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
      const lock = await acquireIndexLock(ctx);
      await lock.commit(
        [
          indexEntry('README', oid),
          indexEntry(view, oid),
          { ...indexEntry(view, oid), pathBytes: bytes },
        ],
        'update',
      );

      // Act
      await submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' });

      // Assert
      const entries = (await readIndex(ctx)).entries;
      const lossy = entries.filter((e) => e.path === view).map((e) => e.pathBytes);
      expect(lossy).toHaveLength(2);
      expect(lossy).toContainEqual(bytes);
      expect(lossy).toContainEqual(undefined);
      expect(entries.map((e) => e.path)).toEqual(
        expect.arrayContaining(['libs/sub', '.gitmodules', 'README']),
      );
    });
  });

  describe('When the superproject is bare', () => {
    it('Then add refuses with WORK_TREE_REQUIRED naming the operation', async () => {
      // Arrange — a bare repo (no work tree) with a HEAD
      const seeded = await buildSeededContext();
      await seeded.fs.writeUtf8(`${seeded.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
      const base = asBareContext(seeded);

      // Act
      const error = await expectRefusal(
        submoduleAdd(base, { url: SUB_URL, path: 'libs/sub' }),
        'WORK_TREE_REQUIRED',
      );

      // Assert
      expect(error.data).toMatchObject({ operation: 'submodule add' });
    });
  });
});

describe('Given a SHA-1 superproject and a submodule remote serving a SHA-256 repository', () => {
  describe('When add clones the submodule', () => {
    it('Then it refuses with SUBMODULE_OBJECT_FORMAT_MISMATCH naming both algorithms', async () => {
      // Arrange — the algorithm is read off the clone's REPORTED format, never
      // inferred from a fetched oid's width: a peer advertising only namespaces
      // `writeFetchedRefs` drops would clone with an empty ref list and an
      // inference-based guard would pass silently. The submodule URL comes from
      // `.gitmodules`, so that peer is attacker-influenceable.
      const { ctx } = await seedSuper({ remoteObjectFormat: 'sha256' });
      const sut = submoduleAdd;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, { url: SUB_URL, path: 'libs/sub' });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toEqual({
        code: 'SUBMODULE_OBJECT_FORMAT_MISMATCH',
        local: 'sha1',
        remote: 'sha256',
      });
    });
  });
});

const unmergedEntry = (path: string, stage: 1 | 2 | 3): IndexEntry => ({
  ...indexEntry(path, `${stage}`.repeat(40) as ObjectId),
  flags: { ...STAGE0_FLAGS, stage },
});

const addUnmerged = async (ctx: Context, path: string): Promise<void> => {
  const { entries } = await readIndex(ctx);
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    [...entries, ...([1, 2, 3] as const).map((stage) => unmergedEntry(path, stage))],
    'update',
  );
};

const stagesOfIndex = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await readIndex(ctx)).entries.map((entry) => `${entry.path}@${entry.flags.stage}`);

describe('submodule add over an index holding unmerged paths', () => {
  describe('Given an unmerged c in the superproject index', () => {
    describe('When submodule add stages the gitlink', () => {
      it('Then the three stages of c stay beside the staged gitlink and .gitmodules', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        await addUnmerged(ctx, 'c');
        const sut = submoduleAdd;

        // Act
        await sut(ctx, { url: SUB_URL, path: 'libs/sub' });

        // Assert
        expect(await stagesOfIndex(ctx)).toEqual([
          '.gitmodules@0',
          'README@0',
          'c@1',
          'c@2',
          'c@3',
          'libs/sub@0',
        ]);
      });
    });
  });

  describe('Given .gitmodules at stages 1, 2 and 3', () => {
    describe('When submodule add stages the gitlink', () => {
      it('Then the new stage-0 .gitmodules alone remains', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        await addUnmerged(ctx, '.gitmodules');
        const sut = submoduleAdd;

        // Act
        await sut(ctx, { url: SUB_URL, path: 'libs/sub' });

        // Assert
        const gitmodules = (await stagesOfIndex(ctx)).filter((stage) =>
          stage.startsWith('.gitmodules'),
        );
        expect(gitmodules).toEqual(['.gitmodules@0']);
      });
    });
  });
});
