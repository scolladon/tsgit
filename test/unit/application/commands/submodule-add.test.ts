import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { submoduleAdd } from '../../../../src/application/commands/submodule.js';
import {
  __resetConfigCacheForTests,
  readConfig,
} from '../../../../src/application/primitives/config-read.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { sanitizeForDisplay, TsgitError } from '../../../../src/domain/error.js';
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

    it('Then it refuses over an untracked file already in the path, leaving it', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/libs/sub/lib.txt`, 'local\n');
      const sut = submoduleAdd;

      // Act
      const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'libs/sub', branch: 'dev' }));

      // Assert
      expect(result).toEqual({ code: 'FILE_EXISTS', path: 'libs/sub' });
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/libs/sub/lib.txt`)).toBe('local\n');
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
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

const TARGET = 'libs/sub';

/** `ctx` with the urls its transport is asked for. */
const observed = (ctx: Context): { ctx: Context; requests: ReadonlyArray<string> } => {
  const requests: string[] = [];
  const transport: HttpTransport = {
    request: (req) => {
      requests.push(req.url);
      return ctx.transport.request(req);
    },
  };
  return { ctx: withTransport(ctx, transport), requests };
};

const inWork = (ctx: Context, path: string): string => `${ctx.layout.workDir}/${path}`;

const textIfThere = async (ctx: Context, path: string): Promise<string | undefined> =>
  (await ctx.fs.exists(path)) ? ctx.fs.readUtf8(path) : undefined;

/** What a refused `add` must leave as it found it. */
const footprint = async (ctx: Context) => ({
  index: await stagesOfIndex(ctx),
  config: await textIfThere(ctx, `${ctx.layout.gitDir}/config`),
  gitmodules: await textIfThere(ctx, inWork(ctx, '.gitmodules')),
  module: await ctx.fs.exists(`${ctx.layout.gitDir}/modules/${TARGET}`),
});

const refusalOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (err) {
    return err instanceof TsgitError ? err.data : err;
  }
  return undefined;
};

const trackPaths = async (ctx: Context, paths: ReadonlyArray<string>): Promise<void> => {
  const { entries } = await readIndex(ctx);
  const added = paths.map((path) => indexEntry(path, 'a'.repeat(40) as ObjectId));
  const lock = await acquireIndexLock(ctx);
  await lock.commit([...entries, ...added], 'update');
};

const writeRepositoryAt = async (ctx: Context, dir: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${dir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.mkdir(`${dir}/objects`);
  await ctx.fs.mkdir(`${dir}/refs`);
};

/** A commit on `main` whose tree holds `.gitmodules`, the index left without it. */
const recordGitmodulesInHead = async (ctx: Context): Promise<void> => {
  const blob = await writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: ENCODER.encode(''),
  });
  const tree = await writeTree(ctx, [
    treeEntry(FILE_MODE.REGULAR, '.gitmodules' as FilePath, blob as ObjectId),
  ]);
  const commit = await writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree,
      parents: [],
      author: IDENTITY,
      committer: IDENTITY,
      message: 'modules',
      extraHeaders: [],
    },
  });
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, `${commit}\n`);
};

type Arrange = (ctx: Context) => Promise<unknown>;

const DIRECTORY_STATES: ReadonlyArray<{ readonly given: string; readonly arrange: Arrange }> = [
  { given: 'an empty directory', arrange: (ctx) => ctx.fs.mkdir(inWork(ctx, TARGET)) },
  {
    given: 'a directory holding a file',
    arrange: (ctx) => ctx.fs.writeUtf8(inWork(ctx, `${TARGET}/lib.txt`), 'local\n'),
  },
  {
    given: 'a directory holding ignored files only',
    arrange: async (ctx) => {
      await ctx.fs.writeUtf8(inWork(ctx, '.gitignore'), '*.log\n');
      await ctx.fs.writeUtf8(inWork(ctx, `${TARGET}/x.log`), 'log\n');
    },
  },
  {
    given: 'a repository with a commit',
    arrange: async (ctx) => {
      await writeRepositoryAt(ctx, inWork(ctx, `${TARGET}/.git`));
      await ctx.fs.writeUtf8(inWork(ctx, `${TARGET}/.git/refs/heads/main`), `${'a'.repeat(40)}\n`);
    },
  },
  {
    given: 'a repository without a commit',
    arrange: (ctx) => writeRepositoryAt(ctx, inWork(ctx, `${TARGET}/.git`)),
  },
];

const OCCUPANTS: ReadonlyArray<{
  readonly given: string;
  readonly arrange: Arrange;
  readonly data: Readonly<Record<string, string>>;
}> = [
  ...DIRECTORY_STATES.map(({ given, arrange }) => ({
    given,
    arrange,
    data: { code: 'FILE_EXISTS', path: TARGET },
  })),
  {
    given: 'a file',
    arrange: (ctx) => ctx.fs.writeUtf8(inWork(ctx, TARGET), 'file\n'),
    data: { code: 'TARGET_DIRECTORY_NOT_EMPTY', path: TARGET },
  },
  {
    given: 'a file above the path',
    arrange: (ctx) => ctx.fs.writeUtf8(inWork(ctx, 'libs'), 'file\n'),
    data: { code: 'NOT_A_DIRECTORY', path: TARGET },
  },
  {
    given: 'a symbolic link',
    arrange: async (ctx) => {
      await ctx.fs.mkdir(inWork(ctx, 'libs'));
      await ctx.fs.symlink('../elsewhere', inWork(ctx, TARGET));
    },
    data: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: TARGET },
  },
  {
    given: 'a symbolic link above the path',
    arrange: async (ctx) => {
      await ctx.fs.mkdir(inWork(ctx, 'real'));
      await ctx.fs.symlink('real', inWork(ctx, 'libs'));
    },
    data: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: TARGET, component: 'libs' },
  },
  {
    given: 'a symbolic link at a tracked path',
    arrange: async (ctx) => {
      await ctx.fs.mkdir(inWork(ctx, 'libs'));
      await ctx.fs.symlink('../elsewhere', inWork(ctx, TARGET));
      await trackPaths(ctx, [TARGET]);
    },
    data: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: TARGET },
  },
  {
    given: 'an entry tracked below the path, deleted',
    arrange: (ctx) => trackPaths(ctx, [`${TARGET}/x`]),
    data: { code: 'SUBMODULE_PATH_EXISTS', path: TARGET },
  },
  {
    given: 'an entry tracked below the path, there',
    arrange: async (ctx) => {
      await ctx.fs.writeUtf8(inWork(ctx, `${TARGET}/x`), 'x\n');
      await trackPaths(ctx, [`${TARGET}/x`]);
    },
    data: { code: 'SUBMODULE_PATH_EXISTS', path: TARGET },
  },
  {
    given: '.gitmodules in the index, missing from the work tree',
    arrange: (ctx) => trackPaths(ctx, ['.gitmodules']),
    data: { code: 'FILE_NOT_FOUND', path: '.gitmodules' },
  },
  {
    given: '.gitmodules in HEAD alone, missing from the work tree',
    arrange: recordGitmodulesInHead,
    data: { code: 'FILE_NOT_FOUND', path: '.gitmodules' },
  },
];

const USED_NAME: ReadonlyArray<{
  readonly given: string;
  readonly arrange: Arrange;
}> = [
  {
    given: 'the name on another path, its module not there',
    arrange: (ctx) =>
      ctx.fs.writeUtf8(inWork(ctx, '.gitmodules'), '[submodule "n"]\n\tpath = other\n'),
  },
  {
    given: 'the name on another path, its module there',
    arrange: async (ctx) => {
      await ctx.fs.writeUtf8(inWork(ctx, '.gitmodules'), '[submodule "n"]\n\tpath = other\n');
      await writeRepositoryAt(ctx, `${ctx.layout.gitDir}/modules/n`);
    },
  },
  {
    given: 'a first section of the name without a path',
    arrange: (ctx) =>
      ctx.fs.writeUtf8(
        inWork(ctx, '.gitmodules'),
        '[submodule "n"]\n\turl = u\n[submodule "n"]\n\tpath = other\n',
      ),
  },
];

const UNSAFE_VALUES: ReadonlyArray<string> = [
  'a\n/../../x',
  '../x\r',
  'a\r/../x',
  'a\r/./x',
  'a\r//x',
  '/\r',
  'C:\r',
  'a\\b',
  'a\r/',
  '-\x01',
  '..',
  'a\0b',
];

describe('submodule add checking its target', () => {
  describe.each(OCCUPANTS)('Given $given at the path', ({ arrange, data }) => {
    describe('When add names it', () => {
      it(`Then it refuses with ${data.code} and nothing is requested`, async () => {
        // Arrange
        const seeded = await seedSuper();
        await arrange(seeded.ctx);
        const { ctx, requests } = observed(seeded.ctx);
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toEqual(data);
        expect(requests).toEqual([]);
        expect(await footprint(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a file at the path', () => {
    describe('When add refuses it', () => {
      it('Then the directory that would hold the module stays, as git leaves it', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        await ctx.fs.writeUtf8(inWork(ctx, TARGET), 'file\n');
        const sut = submoduleAdd;

        // Act
        await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(await ctx.fs.readdir(`${ctx.layout.gitDir}/modules/libs`)).toEqual([]);
      });
    });
  });

  describe('Given a locked index', () => {
    describe('When add runs', () => {
      it('Then it refuses, nothing is requested and nothing is left', async () => {
        // Arrange
        const seeded = await seedSuper();
        const lock = await acquireIndexLock(seeded.ctx);
        const { ctx, requests } = observed(seeded.ctx);
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toEqual(expect.objectContaining({ code: 'RESOURCE_LOCKED' }));
        expect(requests).toEqual([]);
        expect(await footprint(ctx)).toEqual(before);
        await lock.release();
      });
    });
  });

  describe('Given a url without a value in .gitmodules', () => {
    describe('When add runs', () => {
      it('Then it refuses and nothing is requested', async () => {
        // Arrange
        const seeded = await seedSuper();
        await seeded.ctx.fs.writeUtf8(
          inWork(seeded.ctx, '.gitmodules'),
          '[submodule "b"]\n\turl\n',
        );
        const { ctx, requests } = observed(seeded.ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.b.url',
          source: '.gitmodules',
          line: 2,
        });
        expect(requests).toEqual([]);
      });
    });
  });

  describe.each(USED_NAME)('Given $given', ({ arrange }) => {
    describe('When add names it', () => {
      it('Then it refuses with INVALID_OPTION and nothing is requested', async () => {
        // Arrange
        const seeded = await seedSuper();
        await arrange(seeded.ctx);
        const { ctx, requests } = observed(seeded.ctx);
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: 'n' }));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.add.name',
          reason: "'n' already used for path 'other'",
        });
        expect(requests).toEqual([]);
        expect(await footprint(ctx)).toEqual(before);
      });
    });
  });

  describe.each([
    {
      given: 'a tracked path that only starts like the target',
      arrange: (ctx: Context) => trackPaths(ctx, [`${TARGET}x`]),
    },
    {
      given: 'the name already on the same path',
      arrange: (ctx: Context) =>
        ctx.fs.writeUtf8(inWork(ctx, '.gitmodules'), `[submodule "n"]\n\tpath = ${TARGET}\n`),
    },
    {
      given: 'no .gitmodules anywhere',
      arrange: (ctx: Context) => ctx.fs.mkdir(inWork(ctx, 'libs')),
    },
  ])('Given $given', ({ arrange }) => {
    describe('When add names it', () => {
      it('Then it clones the submodule', async () => {
        // Arrange
        const { ctx, remote } = await seedSuper();
        await arrange(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path: TARGET, name: 'n' });

        // Assert
        expect(result.id).toBe(remote.commits.get('main'));
      });
    });
  });

  describe('Given a repository under the module directory a/b', () => {
    describe('When add names a submodule a/b/c', () => {
      it('Then it refuses, naming the repository two parts up', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        await writeRepositoryAt(ctx, `${ctx.layout.gitDir}/modules/a/b`);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: 'a/b/c' }));

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b/c', inside: 'a/b' });
      });
    });
  });

  describe('Given a repository under the module directory a', () => {
    describe('When add names a submodule a/b', () => {
      it('Then it refuses with SUBMODULE_GIT_DIR_NESTED and nothing is requested', async () => {
        // Arrange
        const seeded = await seedSuper();
        await writeRepositoryAt(seeded.ctx, `${seeded.ctx.layout.gitDir}/modules/a`);
        const { ctx, requests } = observed(seeded.ctx);
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: 'a/b' }));

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b', inside: 'a' });
        expect(requests).toEqual([]);
        expect(await footprint(ctx)).toEqual(before);
      });
    });
  });

  describe.each(UNSAFE_VALUES)('Given the unsafe value %j', (value) => {
    describe.each([
      {
        as: 'name',
        opts: { url: SUB_URL, path: TARGET, name: value },
        option: 'submodule.add.name',
      },
      {
        as: 'path',
        opts: { url: SUB_URL, path: value, name: 'safe' },
        option: 'submodule.add.path',
      },
    ])('When add takes it as the $as', ({ as, opts, option }) => {
      it('Then it refuses with INVALID_OPTION and writes nothing', async () => {
        // Arrange
        const { ctx, requests } = observed((await seedSuper()).ctx);
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, opts));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option,
          reason: sanitizeForDisplay(`unsafe ${as} '${value}'`),
        });
        expect(requests).toEqual([]);
        expect(await footprint(ctx)).toEqual(before);
      });
    });
  });
});

const CR_NAME = 'a\r';

const moduleDirOf = (ctx: Context, name: string): string => `${ctx.layout.gitDir}/modules/${name}`;

const gitlinkOf = async (ctx: Context, path: string): Promise<ObjectId | undefined> =>
  (await readIndex(ctx)).entries.find(
    (entry) => entry.path === path && entry.mode === FILE_MODE.GITLINK,
  )?.id;

const namesIn = async (ctx: Context, dir: string): Promise<ReadonlyArray<string>> =>
  (await ctx.fs.readdir(dir)).map((entry) => entry.name).sort();

/** `add` of `a` at `a`: the repository that a second name, `a` and a CR, is read back as. */
const seedShorterName = async () => {
  const seeded = await seedSuper();
  await submoduleAdd(seeded.ctx, { url: SUB_URL, path: 'a' });
  return seeded;
};

const recordWorkTreeOfA = async (ctx: Context, recorded: string): Promise<void> => {
  const config = `${moduleDirOf(ctx, 'a')}/config`;
  const text = await ctx.fs.readUtf8(config);
  await ctx.fs.writeUtf8(config, text.replace(/worktree = .*/, `worktree = ${recorded}`));
};

describe('submodule add reading the repository its .git file leads to', () => {
  describe('Given a name that ends in a carriage return', () => {
    describe('When add runs', () => {
      it('Then it refuses and leaves the clone and the .git file', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: CR_NAME }));

        // Assert
        expect(result).toEqual({
          code: 'GITFILE_NOT_A_REPOSITORY',
          path: `${TARGET}/.git`,
        });
        expect(await footprint(ctx)).toEqual(before);
        expect(await ctx.fs.readUtf8(inWork(ctx, `${TARGET}/.git`))).toBe(
          `gitdir: ../../.git/modules/${CR_NAME}\n`,
        );
        const module = moduleDirOf(ctx, CR_NAME);
        expect(await ctx.fs.readUtf8(`${module}/HEAD`)).toBe('ref: refs/heads/main\n');
        expect(await ctx.fs.readUtf8(`${module}/config`)).toContain(
          `worktree = ../../../${TARGET}\n`,
        );
      });

      it('Then a second call refuses the path as there already', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        const sut = submoduleAdd;
        await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: CR_NAME }));

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: CR_NAME }));

        // Assert
        expect(result).toEqual({ code: 'FILE_EXISTS', path: TARGET });
      });
    });
  });

  describe('Given a name holding a line feed', () => {
    describe('When add runs', () => {
      it('Then it stages the gitlink, frees the index and stops at the section header', async () => {
        // Arrange
        const { ctx, remote } = await seedSuper();
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, name: 'n\nl' }));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'config',
          reason: 'subsection must not contain a newline or NUL',
        });
        expect(await gitlinkOf(ctx, TARGET)).toBe(remote.commits.get('main'));
        expect(await ctx.fs.exists(inWork(ctx, '.gitmodules'))).toBe(false);
        expect(await textIfThere(ctx, `${ctx.layout.gitDir}/config`)).toBe(before.config);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given an index that cannot be replaced', () => {
    describe('When add stages the gitlink', () => {
      it('Then the failure surfaces and the index lock is free', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        const refused = new Error('rename refused');
        const failing: Context = {
          ...ctx,
          fs: Object.assign(Object.create(ctx.fs) as Context['fs'], {
            rename: async (from: string, to: string): Promise<void> => {
              if (to === `${ctx.layout.gitDir}/index`) throw refused;
              return ctx.fs.rename(from, to);
            },
          }),
        };
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(failing, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toBe(refused);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given a .git file that is not there when read back', () => {
    describe('When add runs', () => {
      it('Then it refuses with NOT_A_REPOSITORY', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        const dropping: Context = {
          ...ctx,
          fs: Object.assign(Object.create(ctx.fs) as Context['fs'], {
            write: async (path: string, bytes: Uint8Array) => {
              const written = await ctx.fs.write(path, bytes);
              if (path === inWork(ctx, `${TARGET}/.git`)) await ctx.fs.rm(path);
              return written;
            },
          }),
        };
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(dropping, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toEqual({ code: 'NOT_A_REPOSITORY', path: `${TARGET}/.git` });
      });
    });
  });

  describe('Given the name of a submodule followed by a carriage return, a file of it edited', () => {
    describe('When add runs at another path', () => {
      it('Then it stages the commit of that submodule and restores its files', async () => {
        // Arrange
        const { ctx, remote } = await seedShorterName();
        await ctx.fs.writeUtf8(inWork(ctx, 'a/lib.txt'), 'edited\n');
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path: 'p', name: CR_NAME });

        // Assert
        expect(result.id).toBe(remote.commits.get('main'));
        expect(await gitlinkOf(ctx, 'p')).toBe(remote.commits.get('main'));
        expect(await ctx.fs.readUtf8(inWork(ctx, 'a/lib.txt'))).toBe('lib v1\n');
        expect(await namesIn(ctx, inWork(ctx, 'p'))).toEqual(['.git']);
      });
    });
  });

  describe('Given a file of that submodule edited, and a branch asked for', () => {
    describe('When add runs at another path', () => {
      it('Then the branch is checked out over the edit', async () => {
        // Arrange
        const { ctx } = await seedShorterName();
        await ctx.fs.writeUtf8(inWork(ctx, 'a/lib.txt'), 'edited\n');
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path: 'p', name: CR_NAME, branch: 'dev' });

        // Assert
        expect(result.branch).toBe('dev');
        expect(await ctx.fs.readUtf8(inWork(ctx, 'a/lib.txt'))).toBe('lib dev\n');
      });
    });
  });

  describe('Given the name of a submodule with a detached HEAD followed by a carriage return', () => {
    describe('When add runs at another path', () => {
      it('Then it reports no branch', async () => {
        // Arrange
        const { ctx, remote } = await seedShorterName();
        await ctx.fs.writeUtf8(`${moduleDirOf(ctx, 'a')}/HEAD`, `${remote.commits.get('main')}\n`);
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path: 'p', name: CR_NAME });

        // Assert
        expect(result.branch).toBe('');
        expect(result.id).toBe(remote.commits.get('main'));
      });
    });
  });

  describe.each([
    { given: 'the default branch', opts: {}, content: 'lib v1\n', branch: 'main' },
    { given: 'a named branch', opts: { branch: 'dev' }, content: 'lib dev\n', branch: 'dev' },
  ])('Given a repository recording another directory, and $given', ({ opts, content, branch }) => {
    describe('When add is read back to it', () => {
      it('Then the files are checked out there and the path holds its .git alone', async () => {
        // Arrange
        const { ctx } = await seedShorterName();
        await ctx.fs.mkdir(inWork(ctx, 'elsewhere'));
        await recordWorkTreeOfA(ctx, '../../../elsewhere');
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path: 'p', name: CR_NAME, ...opts });

        // Assert
        expect(result.branch).toBe(branch);
        expect(await ctx.fs.readUtf8(inWork(ctx, 'elsewhere/lib.txt'))).toBe(content);
        expect(await namesIn(ctx, inWork(ctx, 'p'))).toEqual(['.git']);
      });
    });
  });

  describe('Given a repository recording a missing directory', () => {
    describe('When add is read back to it', () => {
      it('Then it refuses with FILE_NOT_FOUND, nothing staged', async () => {
        // Arrange
        const { ctx } = await seedShorterName();
        await recordWorkTreeOfA(ctx, '../../../missing');
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'p', name: CR_NAME }));

        // Assert
        expect(result).toEqual({ code: 'FILE_NOT_FOUND', path: inWork(ctx, 'missing') });
        expect(await footprint(ctx)).toEqual(before);
        expect(await ctx.fs.exists(inWork(ctx, 'p/.git'))).toBe(true);
      });
    });
  });
});

describe('submodule add over what the index holds', () => {
  describe('Given a file recorded where a directory above the path must be', () => {
    describe('When add runs', () => {
      it('Then the gitlink takes its place in the index', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        await trackPaths(ctx, ['libs']);
        const sut = submoduleAdd;

        // Act
        await sut(ctx, { url: SUB_URL, path: TARGET });

        // Assert
        const { entries } = await readIndex(ctx);
        expect(entries.map(({ path }) => path)).toEqual(['.gitmodules', 'README', TARGET]);
      });
    });
  });
});

describe('submodule add and submodule.active', () => {
  describe.each([
    { given: 'one that covers the path', active: 'libs/*', written: false },
    { given: 'one that does not', active: 'other', written: true },
  ])('Given $given', ({ active, written }) => {
    describe('When add runs', () => {
      it('Then the submodule is activated only when it has to be', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          `[submodule]\n\tactive = ${active}\n`,
        );
        const sut = submoduleAdd;

        // Act
        await sut(ctx, { url: SUB_URL, path: TARGET });

        // Assert
        const config = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);
        expect(config.includes('active = true')).toBe(written);
        expect(config).toContain(`url = ${SUB_URL}`);
      });
    });
  });
});

describe('submodule add under a sparse checkout', () => {
  const sparseSuper = async (config: string, patterns: string) => {
    const { ctx, remote } = await seedSuper();
    const { gitDir } = ctx.layout;
    await ctx.fs.writeUtf8(`${gitDir}/config`, `[core]\n\tsparseCheckout = ${config}\n`);
    await ctx.fs.writeUtf8(`${gitDir}/info/sparse-checkout`, patterns);
    return { ctx, remote };
  };

  describe.each([
    { mode: 'cone', config: 'true\n\tsparseCheckoutCone = true', patterns: '/*\n!/*/\n/in/\n' },
    { mode: 'non-cone', config: 'true', patterns: '/.gitmodules\n/in/\n' },
  ])('Given $mode patterns that leave the path out', ({ config, patterns }) => {
    describe('When add runs', () => {
      it('Then it refuses with the clone and the url there, nothing staged and no .gitmodules', async () => {
        // Arrange
        const { ctx } = await sparseSuper(config, patterns);
        const { gitDir } = ctx.layout;
        const before = (await readIndex(ctx)).entries;
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'submodule.add',
          reason: `${TARGET} is outside the sparse checkout`,
        });
        invalidateIndexCache(ctx);
        expect((await readIndex(ctx)).entries).toEqual(before);
        expect(await textIfThere(ctx, inWork(ctx, '.gitmodules'))).toBeUndefined();
        expect(await ctx.fs.readUtf8(`${gitDir}/config`)).toContain(`url = ${SUB_URL}`);
        expect(await ctx.fs.readUtf8(`${gitDir}/config`)).not.toContain('active');
        expect(await ctx.fs.exists(`${gitDir}/modules/${TARGET}/HEAD`)).toBe(true);
      });
    });
  });

  describe.each([
    { given: 'a pattern for the directory at the path', config: 'true', pattern: `/${TARGET}/` },
    { given: 'the sparse checkout off', config: 'false', pattern: '/in/' },
  ])('Given $given', ({ config, pattern }) => {
    describe('When add runs', () => {
      it('Then the gitlink is staged', async () => {
        // Arrange
        const { ctx, remote } = await sparseSuper(config, `/.gitmodules\n${pattern}\n`);
        const sut = submoduleAdd;

        // Act
        await sut(ctx, { url: SUB_URL, path: TARGET });

        // Assert
        expect(await gitlinkOf(ctx, TARGET)).toBe(remote.commits.get('main'));
      });
    });
  });
});

describe('submodule add over a .gitmodules it cannot stage', () => {
  describe('Given a sparse checkout that leaves .gitmodules out', () => {
    describe('When add runs', () => {
      it('Then it refuses with the gitlink staged and .gitmodules written', async () => {
        // Arrange
        const { ctx, remote } = await seedSuper();
        const { gitDir } = ctx.layout;
        await ctx.fs.writeUtf8(`${gitDir}/config`, '[core]\n\tsparseCheckout = true\n');
        await ctx.fs.writeUtf8(`${gitDir}/info/sparse-checkout`, '/libs/\n');
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
        expect(await gitlinkOf(ctx, TARGET)).toBe(remote.commits.get('main'));
        expect(await textIfThere(ctx, inWork(ctx, '.gitmodules'))).toContain(`path = ${TARGET}`);
        expect((await readIndex(ctx)).entries.map(({ path }) => path)).not.toContain('.gitmodules');
        expect(await ctx.fs.readUtf8(`${gitDir}/config`)).not.toContain('active');
      });
    });
  });
});

const withIgnoreCase = async (ignoreCase: boolean): Promise<Context> => {
  const { ctx } = await seedSuper();
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/config`,
    `[core]\n\tignorecase = ${String(ignoreCase)}\n`,
  );
  return ctx;
};

const pathsIn = async (ctx: Context): Promise<ReadonlyArray<string>> => {
  invalidateIndexCache(ctx);
  return (await readIndex(ctx)).entries.map(({ path }) => path);
};

describe('submodule add at a path with a component of .git', () => {
  describe.each([
    { path: '.git/hooks/x', ignoreCase: false },
    { path: 's/.git', ignoreCase: false },
    { path: 's/.Git/x', ignoreCase: true },
  ])('Given the path $path and core.ignoreCase = $ignoreCase', ({ path, ignoreCase }) => {
    describe('When add runs', () => {
      it('Then .gitmodules is staged and no gitlink', async () => {
        // Arrange
        const ctx = await withIgnoreCase(ignoreCase);
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path, name: 'q' });

        // Assert
        expect(result.path).toBe(path);
        expect(await pathsIn(ctx)).toEqual(['.gitmodules', 'README']);
        expect(await textIfThere(ctx, inWork(ctx, '.gitmodules'))).toContain(`path = ${path}`);
        expect(await textIfThere(ctx, `${ctx.layout.gitDir}/config`)).toContain('active = true');
      });
    });
  });

  describe.each([
    { path: 'git~1/x', ignoreCase: true },
    { path: 's/.git /x', ignoreCase: true },
    { path: 's/.Git/x', ignoreCase: false },
  ])('Given the path $path and core.ignoreCase = $ignoreCase', ({ path, ignoreCase }) => {
    describe('When add runs', () => {
      it('Then the url is registered, and nothing is staged nor written in .gitmodules', async () => {
        // Arrange
        const ctx = await withIgnoreCase(ignoreCase);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path, name: 'q' }));

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_INDEX_ENTRY' });
        expect(await pathsIn(ctx)).toEqual(['README']);
        expect(await textIfThere(ctx, inWork(ctx, '.gitmodules'))).toBeUndefined();
        const config = await textIfThere(ctx, `${ctx.layout.gitDir}/config`);
        expect(config).toContain(`url = ${SUB_URL}`);
        expect(config).not.toContain('active');
      });
    });
  });
});

describe('submodule add where the module goes', () => {
  describe.each([
    { given: 'an empty directory', files: [] },
    { given: 'a directory holding another module', files: ['b/HEAD', 'b/objects/own'] },
    { given: 'a directory without a HEAD', files: ['config'] },
  ])('Given $given there', ({ files }) => {
    describe('When add runs', () => {
      it('Then it refuses, nothing is requested and nothing there is touched', async () => {
        // Arrange
        const seeded = await seedSuper();
        const { ctx, requests } = observed(seeded.ctx);
        const moduleDir = `${ctx.layout.gitDir}/modules/a`;
        await ctx.fs.mkdir(moduleDir);
        for (const file of files) await ctx.fs.writeUtf8(`${moduleDir}/${file}`, 'own\n');
        const before = await footprint(ctx);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'z', name: 'a' }));

        // Assert
        expect(result).toEqual({ code: 'FILE_EXISTS', path: '.git/modules/a' });
        expect(requests).toEqual([]);
        expect(await footprint(ctx)).toEqual(before);
        for (const file of files) {
          expect(await ctx.fs.readUtf8(`${moduleDir}/${file}`)).toBe('own\n');
        }
        expect(await ctx.fs.exists(inWork(ctx, 'z'))).toBe(false);
      });
    });
  });
});

describe('submodule add with a file where the module goes', () => {
  describe('Given a file there', () => {
    describe('When add runs', () => {
      it('Then it refuses, the file stays and an empty directory is left at the path', async () => {
        // Arrange
        const { ctx } = await seedSuper();
        const moduleDir = `${ctx.layout.gitDir}/modules/a`;
        await ctx.fs.writeUtf8(moduleDir, 'own\n');
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'z', name: 'a' }));

        // Assert
        expect(result).toMatchObject({ code: 'NOT_A_DIRECTORY' });
        expect(await ctx.fs.readUtf8(moduleDir)).toBe('own\n');
        expect(await ctx.fs.readdir(inWork(ctx, 'z'))).toEqual([]);
      });
    });
  });
});

describe('Given a superproject whose .gitignore names .gitmodules', () => {
  describe('When add runs', () => {
    it('Then .gitmodules is staged beside the gitlink', async () => {
      // Arrange
      const { ctx } = await seedSuper();
      await ctx.fs.writeUtf8(inWork(ctx, '.gitignore'), '.gitmodules\n');
      const sut = submoduleAdd;

      // Act
      await sut(ctx, { url: SUB_URL, path: 'sub' });

      // Assert
      expect(await pathsIn(ctx)).toEqual(['.gitmodules', 'README', 'sub']);
    });
  });
});

describe('submodule add over a locked .gitmodules', () => {
  describe('Given .gitmodules.lock held and no wait allowed', () => {
    describe('When add runs', () => {
      it('Then it refuses with the url registered, the gitlink staged and .gitmodules as it was', async () => {
        // Arrange
        const { ctx, remote } = await seedSuper();
        const lock = inWork(ctx, '.gitmodules.lock');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tconfigLockTimeout = 0\n');
        await ctx.fs.writeUtf8(inWork(ctx, '.gitmodules'), '# kept\n');
        await ctx.fs.writeUtf8(lock, '');
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET }));

        // Assert
        expect(result).toEqual({ code: 'RESOURCE_LOCKED', resource: 'config', path: lock });
        expect(await gitlinkOf(ctx, TARGET)).toBe(remote.commits.get('main'));
        expect(await textIfThere(ctx, inWork(ctx, '.gitmodules'))).toBe('# kept\n');
        expect((await readConfig(ctx)).submodule?.get(TARGET)?.url).toBe(SUB_URL);
      });
    });
  });
});

describe('submodule add over a .gitmodules key held twice', () => {
  const ROW = '[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = one\n\tbranch = one\n';
  const REWRITTEN = ROW.replace('url = one', `url = ${SUB_URL}`);

  describe.each([
    { key: 'path', second: 'libs/sub', kept: ROW },
    { key: 'url', second: 'two', kept: ROW },
    { key: 'branch', second: 'two', kept: REWRITTEN },
  ])('Given a second $key in the row of the name', ({ key, second, kept }) => {
    describe('When add runs with a branch', () => {
      it('Then it refuses with both values kept, the keys before them written and nothing of it staged', async () => {
        // Arrange
        const { ctx, remote } = await seedSuper();
        const file = inWork(ctx, '.gitmodules');
        const doubled = `\t${key} = ${second}\n`;
        await ctx.fs.writeUtf8(file, `${ROW}${doubled}`);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: TARGET, branch: 'main' }));

        // Assert
        expect(result).toMatchObject({
          code: 'CONFIG_MULTIPLE_VALUES',
          key: `submodule.${TARGET}.${key}`,
          count: 2,
          requested: 'overwrite',
        });
        expect(await ctx.fs.readUtf8(file)).toBe(`${kept}${doubled}`);
        expect(await gitlinkOf(ctx, TARGET)).toBe(remote.commits.get('main'));
        expect(await pathsIn(ctx)).toEqual(['README', TARGET]);
      });
    });
  });
});

const NO_WAIT = '[core]\n\tconfigLockTimeout = 0\n';
const BAD_TIMEOUT = '[core]\n\tconfigLockTimeout = abc\n';

/** A seeded superproject with `text` added to its config, its warnings kept. */
const seedSuperConfigured = async (text: string) => {
  const seeded = await seedSuper();
  const config = `${seeded.ctx.layout.gitDir}/config`;
  const before = (await textIfThere(seeded.ctx, config)) ?? '';
  await seeded.ctx.fs.writeUtf8(config, `${before}${text}`);
  __resetConfigCacheForTests();
  const warnings: string[] = [];
  const ctx: Context = { ...seeded.ctx, logger: { warn: (message) => warnings.push(message) } };
  return { ctx, config, warnings };
};

describe('submodule add over a config it cannot write', () => {
  describe('Given a locked config and no wait', () => {
    describe('When add runs', () => {
      it('Then it returns, warns for the url and for active, and stages both', async () => {
        // Arrange
        const { ctx, config, warnings } = await seedSuperConfigured(NO_WAIT);
        const before = await ctx.fs.readUtf8(config);
        await ctx.fs.writeUtf8(`${config}.lock`, '');
        const sut = submoduleAdd;

        // Act
        const result = await sut(ctx, { url: SUB_URL, path: 'libs/sub' });

        // Assert
        expect(result.path).toBe('libs/sub');
        expect(warnings).toEqual([
          'submodule url left unregistered in the config',
          'submodule left not marked active in the config',
        ]);
        expect(await pathsIn(ctx)).toEqual(['.gitmodules', 'README', 'libs/sub']);
        expect(await ctx.fs.readUtf8(config)).toBe(before);
      });
    });
  });

  describe('Given the url of the submodule held twice', () => {
    const DOUBLED = '[submodule "libs/sub"]\n\turl = one\n\turl = two\n';

    describe('When add runs', () => {
      it('Then it keeps both, marks it active and warns once', async () => {
        // Arrange
        const { ctx, config, warnings } = await seedSuperConfigured(DOUBLED);
        const sut = submoduleAdd;

        // Act
        await sut(ctx, { url: SUB_URL, path: 'libs/sub' });

        // Assert
        const text = await ctx.fs.readUtf8(config);
        expect(text).toContain('\turl = one\n\turl = two\n');
        expect(text).toContain('active = true');
        expect(warnings).toEqual(['submodule url left unregistered in the config']);
      });
    });
  });

  describe('Given a lock timeout that is not a number', () => {
    describe('When add runs', () => {
      it('Then it refuses the value', async () => {
        // Arrange
        const { ctx, warnings } = await seedSuperConfigured(BAD_TIMEOUT);
        const sut = submoduleAdd;

        // Act
        const result = await refusalOf(sut(ctx, { url: SUB_URL, path: 'libs/sub' }));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_BAD_NUMERIC_VALUE', value: 'abc' });
        expect(warnings).toEqual([]);
      });
    });
  });
});
