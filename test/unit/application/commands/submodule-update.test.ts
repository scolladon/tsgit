import { describe, expect, it } from 'vitest';
import { add } from '../../../../src/application/commands/add.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { submoduleUpdate } from '../../../../src/application/commands/submodule.js';
import {
  __resetConfigCacheForTests,
  readConfig,
} from '../../../../src/application/primitives/config-read.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { deriveSubmoduleCloneContext } from '../../../../src/application/primitives/internal/submodule-context.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { updateConfigOperations } from '../../../../src/application/primitives/update-config.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import {
  operationAborted,
  permissionDenied,
  TsgitError,
  unsupportedOperation,
} from '../../../../src/domain/error.js';
import { type IndexEntry, STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import type { HttpTransport } from '../../../../src/ports/http-transport.js';
import { NO_WAIT, refusalOf } from '../config-lock-fixtures.js';
import { buildSeededContext } from '../primitives/fixtures.js';
import { asBareContext } from './fixtures.js';
import { buildDivergentRemote, buildSubmoduleRemote } from './submodule-network-fixture.js';

const ENCODER = new TextEncoder();
const SUB_URL = 'https://remote.example/sub.git';
const BOGUS_OID = 'f'.repeat(40) as ObjectId;
const IDENTITY = {
  name: 'Super',
  email: 'super@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;

const withTransport = (ctx: Context, transport: HttpTransport): Context => ({ ...ctx, transport });

const entry = (
  path: string,
  id: ObjectId,
  mode: typeof FILE_MODE.REGULAR | typeof FILE_MODE.GITLINK,
): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: STAGE0_FLAGS,
  path: path as FilePath,
});

interface SeededSuper {
  readonly ctx: Context;
  readonly pinned: ObjectId;
}

/**
 * Seed a checked-out superproject pinning submodule `lib`: `.gitmodules` on disk,
 * the gitlink in the index, optionally registered config / an `update` mode. The
 * pin defaults to the remote's `main` commit (override for the missing-oid case).
 */
const seedSuper = async (
  opts: {
    readonly register?: boolean;
    readonly update?: string;
    readonly pinnedOverride?: ObjectId;
  } = {},
): Promise<SeededSuper> => {
  const base = await buildSeededContext();
  const remote = await buildSubmoduleRemote(base, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  const pinned = opts.pinnedOverride ?? (remote.commits.get('main') as ObjectId);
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
  const updateLine = opts.update !== undefined ? `\tupdate = ${opts.update}\n` : '';
  await base.fs.writeUtf8(
    `${base.layout.workDir}/.gitmodules`,
    `[submodule "lib"]\n\tpath = lib\n\turl = ${SUB_URL}\n${updateLine}`,
  );
  const lock = await acquireIndexLock(base);
  await lock.commit(
    [entry('README', blob, FILE_MODE.REGULAR), entry('lib', pinned, FILE_MODE.GITLINK)],
    'update',
  );
  if (opts.register === true) {
    await updateConfigOperations(base, [
      { kind: 'set', section: 'submodule', subsection: 'lib', key: 'url', value: SUB_URL },
    ]);
  }
  return { ctx: withTransport(base, remote.transport), pinned };
};

describe('Given a superproject pinning a registered submodule', () => {
  describe('When update clones the missing module and checks out the pin', () => {
    it('Then it detaches the module HEAD at the pinned oid and materialises the tree', async () => {
      // Arrange
      const { ctx, pinned } = await seedSuper({ register: true });
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });
      // Assert
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/lib/HEAD`)).toBe(`${pinned}\n`);
      expect(result.entries[0]).toMatchObject({ cloned: true, changed: true, mode: 'checkout' });
      expect(result.entries[0]?.id).toBe(pinned);
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/lib/lib.txt`)).toBe('lib v1\n');
    });

    it('Then a subsectionless [submodule] active is a pathspec that leaves the submodule out', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true });
      await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('[submodule]\n\tactive = maybe\n'));
      __resetConfigCacheForTests();

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert
      expect(result.entries).toEqual([]);
    });

    it('Then a subsectionless [submodule] active matching every path updates it', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true });
      await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('[submodule]\n\tactive = .\n'));
      __resetConfigCacheForTests();

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert
      expect(result.entries[0]).toMatchObject({ cloned: true, changed: true, mode: 'checkout' });
    });

    it('Then a second update is an idempotent no-op', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true });
      await submoduleUpdate(ctx, { paths: ['lib'] });
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });
      // Assert
      expect(result.entries[0]).toMatchObject({ cloned: false, changed: false });
    });
  });

  describe('When the submodule is not registered', () => {
    it('Then update without init skips it (not initialised)', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: false });
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });
      // Assert
      expect(result.entries).toHaveLength(0);
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });

    it('Then update --init registers then clones it', async () => {
      // Arrange
      const { ctx, pinned } = await seedSuper({ register: false });
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'], init: true });
      // Assert
      const config = await readConfig(ctx);
      expect(config.submodule?.get('lib')?.url).toBe(SUB_URL);
      expect(result.entries[0]).toMatchObject({ cloned: true, changed: true });
      expect(result.entries[0]?.id).toBe(pinned);
    });
  });

  describe('When update=none is configured', () => {
    it('Then the submodule is skipped without cloning', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true, update: 'none' });
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });
      // Assert
      expect(result.entries[0]).toMatchObject({ mode: 'none', changed: false, cloned: false });
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });
  });

  describe('When a path is not a submodule', () => {
    it('Then update refuses with PATHSPEC_NO_MATCH', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true });
      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['nope'] });
      } catch (err) {
        caught = err;
      }
      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data.code).toBe('PATHSPEC_NO_MATCH');
    });
  });

  describe('When the pinned oid is absent from the cloned objects', () => {
    it('Then update refuses with OBJECT_NOT_FOUND naming the oid', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true, pinnedOverride: BOGUS_OID });
      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }
      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data.code).toBe('OBJECT_NOT_FOUND');
      expect((caught as TsgitError).data).toMatchObject({ id: BOGUS_OID });
    });
  });

  describe('When a decoy gitlink at a different path precedes the target', () => {
    it('Then the pin comes from the matching gitlink, not just any gitlink', async () => {
      // Arrange — an unrelated gitlink (bogus oid) sorts before "lib" in the index
      const { ctx, pinned } = await seedSuper({ register: true });
      const lock = await acquireIndexLock(ctx);
      await lock.commit(
        [
          entry('README', pinned, FILE_MODE.REGULAR),
          entry('a-decoy', BOGUS_OID, FILE_MODE.GITLINK),
          entry('lib', pinned, FILE_MODE.GITLINK),
        ],
        'update',
      );

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert — "lib" reconciled to ITS pin, not the decoy's bogus oid
      expect(result.entries[0]?.id).toBe(pinned);
    });
  });

  describe('When --init runs with a second, unselected submodule declared', () => {
    it('Then only the selected submodule is registered', async () => {
      // Arrange — declare a second submodule that the paths filter excludes
      const { ctx } = await seedSuper({ register: false });
      await ctx.fs.append(
        `${ctx.layout.workDir}/.gitmodules`,
        encode('[submodule "other"]\n\tpath = other\n\turl = ../other\n'),
      );

      // Act
      await submoduleUpdate(ctx, { paths: ['lib'], init: true });

      // Assert — init was scoped to "lib"; "other" stays absent from config
      const config = await readConfig(ctx);
      expect(config.submodule?.get('lib')?.url).toBe(SUB_URL);
      expect(config.submodule?.get('other')?.url).toBeUndefined();
    });
  });

  describe('When --init reaches a pinned row whose .gitmodules has no url', () => {
    it('Then it refuses with INVALID_OPTION naming submodule.lib.url and clones nothing', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: false });
      await ctx.fs.writeUtf8(
        `${ctx.layout.workDir}/.gitmodules`,
        '[submodule "lib"]\n\tpath = lib\n',
      );
      const sut = submoduleUpdate;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, { paths: ['lib'], init: true });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'INVALID_OPTION',
        option: 'submodule.lib.url',
        reason: 'no url in .gitmodules',
      });
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });
  });
});

describe('Given a bare superproject', () => {
  describe('When update runs', () => {
    it('Then it refuses with WORK_TREE_REQUIRED naming the operation', async () => {
      // Arrange — a bare repo (no work tree) with a HEAD
      const seeded = await buildSeededContext();
      await seeded.fs.writeUtf8(`${seeded.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
      const base = asBareContext(seeded);

      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(base, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toMatchObject({
        code: 'WORK_TREE_REQUIRED',
        operation: 'submodule update',
      });
    });
  });
});

/**
 * Seed a superproject whose submodule `lib` pins the divergent `m2`, while the
 * module clones onto `main` (m1) — so a rebase/merge reconciliation is real.
 */
const seedDivergent = async (update: string): Promise<{ ctx: Context; m2: ObjectId }> => {
  const base = await buildSeededContext();
  const remote = await buildDivergentRemote(base);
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
  await base.fs.writeUtf8(
    `${base.layout.workDir}/.gitmodules`,
    `[submodule "lib"]\n\tpath = lib\n\turl = ${SUB_URL}\n\tupdate = ${update}\n`,
  );
  const lock = await acquireIndexLock(base);
  await lock.commit(
    [entry('README', blob, FILE_MODE.REGULAR), entry('lib', remote.m2, FILE_MODE.GITLINK)],
    'update',
  );
  await updateConfigOperations(base, [
    { kind: 'set', section: 'submodule', subsection: 'lib', key: 'url', value: SUB_URL },
  ]);
  const ctx = withTransport(base, remote.transport);
  // Check the module out, then put it on its branch `main` and give it a local `[user]` (a
  // real user has a global identity; tsgit's readConfig is local-only). The reconcile update
  // then finds `.git` and rebases/merges onto the pin.
  await submoduleUpdate(ctx, { paths: ['lib'], mode: 'checkout' });
  const child = deriveSubmoduleCloneContext(ctx, 'lib', 'lib' as FilePath);
  await child.fs.append(
    `${child.layout.gitDir}/config`,
    encode(`[user]\n\tname = ${IDENTITY.name}\n\temail = ${IDENTITY.email}\n`),
  );
  await checkout(child, { rev: 'main' });
  return { ctx, m2: remote.m2 };
};

describe('Given a submodule whose branch diverges from the pinned commit', () => {
  describe('When update --rebase reconciles it', () => {
    it('Then it replays the branch onto the pin (linear), keeping both sides', async () => {
      // Arrange
      const { ctx } = await seedDivergent('rebase');
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });
      // Assert
      expect(result.entries[0]).toMatchObject({ mode: 'rebase', changed: true });
      const reflog = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/lib/logs/HEAD`);
      expect(reflog).toContain('rebase');
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/lib/a.txt`)).toBe('a only\n');
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/lib/m.txt`)).toBe('m only\n');
    });
  });

  describe('When update --merge reconciles it', () => {
    it('Then it creates a merge commit (two parents) on the branch', async () => {
      // Arrange
      const { ctx, m2 } = await seedDivergent('merge');
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });
      // Assert
      expect(result.entries[0]).toMatchObject({ mode: 'merge', changed: true });
      const reflog = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/lib/logs/HEAD`);
      expect(reflog).toContain('merge');
      const child = deriveSubmoduleCloneContext(ctx, 'lib', 'lib' as FilePath);
      const head = await readObject(child, await resolveRef(child, 'HEAD' as RefName));
      if (head.type !== 'commit') throw new Error('expected a commit at HEAD');
      expect(head.data.parents).toHaveLength(2);
      expect(head.data.parents).toContain(m2);
    });
  });

  describe('When opts.mode overrides a configured update mode', () => {
    it('Then --checkout overrides update=none and detaches at the pin', async () => {
      // Arrange
      const { ctx, m2 } = await seedDivergent('none');
      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'], mode: 'checkout' });
      // Assert
      expect(result.entries[0]).toMatchObject({ mode: 'checkout', changed: true });
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/lib/HEAD`)).toBe(`${m2}\n`);
    });
  });
});

describe('Given a freshly cloned submodule already sitting at the pinned commit', () => {
  describe('When update runs with update = merge', () => {
    it('Then the pin is checked out, whatever mode is configured', async () => {
      // Arrange
      const { ctx } = await seedSuper({ register: true, update: 'merge' });

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert
      expect(result.entries[0]).toMatchObject({ mode: 'checkout', changed: true, cloned: true });
    });
  });
});

/**
 * Seed a superproject pinning submodule `lib` (`.gitmodules` on disk, gitlink in
 * the index, HEAD on `main`) whose `.git/config` is the verbatim `configText` —
 * so a present-but-valueless `submodule.lib.url` can be expressed (git's CLI /
 * `updateConfigOperations` cannot emit a valueless entry, file-write is
 * mandatory). The pin is the remote's `main` commit so a checkout-mode update has
 * a real source.
 */
const seedSuperWithConfigText = async (configText: string): Promise<Context> => {
  const base = await buildSeededContext();
  const remote = await buildSubmoduleRemote(base, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  const pinned = remote.commits.get('main') as ObjectId;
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
  await base.fs.writeUtf8(
    `${base.layout.workDir}/.gitmodules`,
    `[submodule "lib"]\n\tpath = lib\n\turl = ${SUB_URL}\n`,
  );
  const lock = await acquireIndexLock(base);
  await lock.commit(
    [entry('README', blob, FILE_MODE.REGULAR), entry('lib', pinned, FILE_MODE.GITLINK)],
    'update',
  );
  await base.fs.writeUtf8(`${base.layout.gitDir}/config`, configText);
  return withTransport(base, remote.transport);
};

/**
 * Controls line numbers: the valueless `url` lands at line 4.
 * Line 1: [core]
 * Line 2: \trepositoryformatversion = 0
 * Line 3: [submodule "lib"]
 * Line 4: \turl           <- valueless
 */
const VALUELESS_URL_CONFIG = '[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl\n';
const VALUELESS_URL_LINE = 4;

/** Same shape but a valued url — the guard must no-op. */
const VALUED_URL_CONFIG = `[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl = ${SUB_URL}\n`;

/** `[submodule "lib"]` present but no url line — the absent case. */
const ABSENT_URL_CONFIG = '[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n';

describe('Given a superproject whose submodule.lib.url is present-but-valueless', () => {
  describe('When submoduleUpdate reaches the url-undefined branch', () => {
    it('Then it refuses with CONFIG_MISSING_VALUE naming submodule.lib.url at its line', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(VALUELESS_URL_CONFIG);

      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }

      // Assert — each field individually (mutation-resistant)
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data as {
        code: string;
        key: string;
        line: number;
        source: string;
      };
      expect(data.code).toBe('CONFIG_MISSING_VALUE');
      expect(data.key).toBe('submodule.lib.url');
      expect(data.line).toBe(VALUELESS_URL_LINE);
      expect(data.source).toMatch(/\/config$/);
    });
  });
});

describe('Given a superproject whose submodule.lib.url is valued', () => {
  describe('When submoduleUpdate runs', () => {
    it('Then the url guard no-ops and the pin is checked out', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(VALUED_URL_CONFIG);

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert — no CONFIG_MISSING_VALUE; the valued url resolved to a clone
      expect(result.entries[0]).toMatchObject({ cloned: true, changed: true, mode: 'checkout' });
    });
  });
});

describe('Given a superproject with [submodule "lib"] but no url (absent)', () => {
  describe('When submoduleUpdate runs without init', () => {
    it('Then the guard no-ops and the unregistered submodule is skipped', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(ABSENT_URL_CONFIG);

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert — absent url skips the row, no death
      expect(result.entries).toHaveLength(0);
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
    });
  });
});

/**
 * Seed a superproject pinning submodule `lib` (gitlink at the remote's `main`
 * commit) with an independently-controlled `.gitmodules` update mode and config
 * update mode. The pin matches the remote tip, so a `checkout`-mode update clones
 * and detaches (`changed: true`), while a `none`-mode update skips
 * (`changed: false, cloned: false`) — the observable difference that proves which
 * mode won the precedence chain. `gitmodulesMode`/`configMode` of `undefined`
 * omit the respective `update` line.
 */
const seedSuperWithModes = async (opts: {
  readonly gitmodulesMode?: string;
  readonly configMode?: string;
}): Promise<Context> => {
  const base = await buildSeededContext();
  const remote = await buildSubmoduleRemote(base, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  const pinned = remote.commits.get('main') as ObjectId;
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
  const gmUpdate = opts.gitmodulesMode !== undefined ? `\tupdate = ${opts.gitmodulesMode}\n` : '';
  await base.fs.writeUtf8(
    `${base.layout.workDir}/.gitmodules`,
    `[submodule "lib"]\n\tpath = lib\n\turl = ${SUB_URL}\n${gmUpdate}`,
  );
  const lock = await acquireIndexLock(base);
  await lock.commit(
    [entry('README', blob, FILE_MODE.REGULAR), entry('lib', pinned, FILE_MODE.GITLINK)],
    'update',
  );
  const cfgUpdate = opts.configMode !== undefined ? `\tupdate = ${opts.configMode}\n` : '';
  await base.fs.writeUtf8(
    `${base.layout.gitDir}/config`,
    `[submodule "lib"]\n\turl = ${SUB_URL}\n${cfgUpdate}`,
  );
  return withTransport(base, remote.transport);
};

describe('Given a superproject whose submodule update mode is sourced from config', () => {
  describe('When submoduleUpdate resolves the mode-precedence chain (CLI > config > .gitmodules > default)', () => {
    it.each([
      {
        label: 'config update=checkout overrides .gitmodules update=none',
        seedOpts: { gitmodulesMode: 'none', configMode: 'checkout' },
        actOpts: { paths: ['lib'] },
        expected: { mode: 'checkout', changed: true, cloned: true },
        checkNoModules: false,
      },
      {
        label: 'config update=none overrides .gitmodules update=checkout',
        seedOpts: { gitmodulesMode: 'checkout', configMode: 'none' },
        actOpts: { paths: ['lib'] },
        expected: { mode: 'none', changed: false, cloned: false },
        checkNoModules: true,
      },
      {
        label: 'opts.mode (CLI) overrides config update=none',
        seedOpts: { configMode: 'none' },
        actOpts: { paths: ['lib'], mode: 'checkout' },
        expected: { mode: 'checkout', changed: true, cloned: true },
        checkNoModules: false,
      },
      {
        label: 'only config sets the update mode (.gitmodules unset)',
        seedOpts: { configMode: 'none' },
        actOpts: { paths: ['lib'] },
        expected: { mode: 'none', changed: false, cloned: false },
        checkNoModules: false,
      },
      {
        label: 'only .gitmodules sets the update mode (config unset)',
        seedOpts: { gitmodulesMode: 'none' },
        actOpts: { paths: ['lib'] },
        expected: { mode: 'none', changed: false, cloned: false },
        checkNoModules: false,
      },
      {
        label: 'neither config nor .gitmodules sets the update mode (checkout default)',
        seedOpts: {},
        actOpts: { paths: ['lib'] },
        expected: { mode: 'checkout', changed: true, cloned: true },
        checkNoModules: false,
      },
    ] as const)('Then $label', async ({ seedOpts, actOpts, expected, checkNoModules }) => {
      // Arrange
      const ctx = await seedSuperWithModes(seedOpts);

      // Act
      const result = await submoduleUpdate(ctx, actOpts);

      // Assert
      expect(result.entries[0]).toMatchObject(expected);
      if (checkNoModules) {
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules`)).toBe(false);
      }
    });
  });

  describe('When the config update mode is an unrecognised value', () => {
    it('Then it refuses with INVALID_OPTION naming submodule.lib.update', async () => {
      // Arrange
      const ctx = await seedSuperWithModes({ configMode: 'bogus' });

      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }

      // Assert — each field individually (mutation-resistant)
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data as {
        code: string;
        option: string;
        reason: string;
      };
      expect(data.code).toBe('INVALID_OPTION');
      expect(data.option).toBe('submodule.lib.update');
      expect(data.reason).toContain("invalid value 'bogus'");
    });
  });

  describe('When opts.mode shadows an unrecognised config update mode', () => {
    it('Then the CLI mode wins and the config value is never validated', async () => {
      // Arrange
      const ctx = await seedSuperWithModes({ configMode: 'bogus' });

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'], mode: 'checkout' });

      // Assert — git does not validate a config value a CLI mode shadows
      expect(result.entries[0]).toMatchObject({ mode: 'checkout', changed: true });
    });
  });
});

/**
 * Controls line numbers for the valueless `submodule.lib.update` case.
 * Line 1: [core]
 * Line 2: \trepositoryformatversion = 0
 * Line 3: [submodule "lib"]
 * Line 4: \turl = <SUB_URL>
 * Line 5: \tupdate          <- valueless
 */
const VALUELESS_UPDATE_CONFIG = `[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl = ${SUB_URL}\n\tupdate\n`;
const VALUELESS_UPDATE_LINE = 5;

describe('Given a superproject whose submodule.lib.update is present-but-valueless', () => {
  describe('When submoduleUpdate resolves the update mode', () => {
    it('Then it refuses with CONFIG_MISSING_VALUE naming submodule.lib.update at its line', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(VALUELESS_UPDATE_CONFIG);

      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }

      // Assert — each field individually (mutation-resistant)
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data as {
        code: string;
        key: string;
        line: number;
        source: string;
      };
      expect(data.code).toBe('CONFIG_MISSING_VALUE');
      expect(data.key).toBe('submodule.lib.update');
      expect(data.line).toBe(VALUELESS_UPDATE_LINE);
      expect(data.source).toMatch(/\/config$/);
    });
  });
});

/**
 * Co-occurrence fixtures pinning git's UPDATE-PRIORITY ordering: `git submodule
 * update` reads `submodule.<n>.update` BEFORE `url` and reports it with strict
 * priority regardless of file-line order — even when `url` is valueless on an
 * earlier line. It reports `url` only when `update` is valued/absent.
 *
 * url@L4 valueless, update@L5 valueless → reports update (NOT the earlier url).
 */
const URL_THEN_UPDATE_VALUELESS_CONFIG =
  '[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl\n\tupdate\n';
/** update@L4 valueless, url@L5 valueless → reports update. */
const UPDATE_THEN_URL_VALUELESS_CONFIG =
  '[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\tupdate\n\turl\n';
/** url@L4 valueless, update absent → reports url (the url path still works). */
const URL_VALUELESS_UPDATE_ABSENT_CONFIG =
  '[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl\n';

describe('Given a superproject whose submodule.lib has co-occurring valueless keys', () => {
  describe('When submoduleUpdate resolves the valueless-key priority', () => {
    it.each([
      {
        label:
          'url valueless on an earlier line than a valueless update reports update, not the earlier-line url',
        config: URL_THEN_UPDATE_VALUELESS_CONFIG,
        key: 'submodule.lib.update',
      },
      {
        label: 'update valueless on an earlier line than a valueless url reports update',
        config: UPDATE_THEN_URL_VALUELESS_CONFIG,
        key: 'submodule.lib.update',
      },
      {
        label: 'url valueless and update absent reports url (the url path still refuses)',
        config: URL_VALUELESS_UPDATE_ABSENT_CONFIG,
        key: 'submodule.lib.url',
      },
    ])('Then it reports $key ($label)', async ({ config, key }) => {
      // Arrange
      const ctx = await seedSuperWithConfigText(config);

      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data as { code: string; key: string };
      expect(data.code).toBe('CONFIG_MISSING_VALUE');
      expect(data.key).toBe(key);
    });
  });
});

describe('Given a submodule.lib.update without a value before a line that gives one', () => {
  describe('When update runs', () => {
    it('Then the last line decides', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(
        `[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl = ${SUB_URL}\n\tupdate\n\tupdate = none\n`,
      );
      const sut = submoduleUpdate;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.entries.map((e) => e.mode)).toEqual(['none']);
    });
  });
});

/** `[submodule "lib"]` with a boolean-refused `active` value, alongside a valued `url`. */
const BAD_ACTIVE_CONFIG = `[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl = ${SUB_URL}\n\tactive = maybe\n`;

/** Same shape but a valid `active` value — the guard must no-op. */
const VALID_ACTIVE_CONFIG = `[core]\n\trepositoryformatversion = 0\n[submodule "lib"]\n\turl = ${SUB_URL}\n\tactive = true\n`;

describe('Given a superproject whose submodule.lib.active holds a value git refuses', () => {
  describe('When submoduleUpdate runs', () => {
    it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE naming submodule.lib.active', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(BAD_ACTIVE_CONFIG);

      // Act
      let caught: unknown;
      try {
        await submoduleUpdate(ctx, { paths: ['lib'] });
      } catch (err) {
        caught = err;
      }

      // Assert — each field individually (mutation-resistant)
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data as {
        code: string;
        key: string;
        value: string;
        source: string;
      };
      expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
      expect(data.key).toBe('submodule.lib.active');
      expect(data.value).toBe('maybe');
      expect(data.source).toMatch(/\/config$/);
    });
  });
});

describe('Given a superproject whose submodule.lib.active holds a value git accepts', () => {
  describe('When submoduleUpdate runs', () => {
    it('Then the guard no-ops and the pin is checked out', async () => {
      // Arrange
      const ctx = await seedSuperWithConfigText(VALID_ACTIVE_CONFIG);

      // Act
      const result = await submoduleUpdate(ctx, { paths: ['lib'] });

      // Assert
      expect(result.entries[0]).toMatchObject({ cloned: true, changed: true, mode: 'checkout' });
    });
  });
});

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

const OCCUPIED: ReadonlyArray<{
  readonly given: string;
  readonly file: string;
  readonly ignored?: string;
}> = [
  { given: 'a directory holding a file', file: 'lib/local.txt' },
  { given: 'a directory holding a file the submodule also has', file: 'lib/lib.txt' },
  { given: 'a directory holding an empty directory', file: 'lib/empty/' },
  { given: 'a directory holding ignored files only', file: 'lib/x.log', ignored: '*.log\n' },
  { given: 'an ignored directory holding a file', file: 'lib/local.txt', ignored: 'lib\n' },
  { given: 'a file', file: 'lib' },
];

const occupy = async (ctx: Context, file: string): Promise<void> => {
  if (file.endsWith('/')) await ctx.fs.mkdir(inWork(ctx, file.slice(0, -1)));
  else await ctx.fs.writeUtf8(inWork(ctx, file), 'local\n');
};

describe('commands/submodule — first clone by update', () => {
  describe.each(OCCUPIED)('Given $given at its path', ({ file, ignored }) => {
    describe('When update runs with init', () => {
      it('Then it refuses with TARGET_DIRECTORY_NOT_EMPTY and nothing is requested', async () => {
        // Arrange
        const seeded = await seedSuper();
        if (ignored !== undefined) {
          await seeded.ctx.fs.writeUtf8(inWork(seeded.ctx, '.gitignore'), ignored);
        }
        await occupy(seeded.ctx, file);
        const { ctx, requests } = observed(seeded.ctx);
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx, { init: true }));

        // Assert
        expect(result).toEqual({ code: 'TARGET_DIRECTORY_NOT_EMPTY', path: 'lib' });
        expect(requests).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/lib`)).toBe(false);
      });
    });
  });

  describe('Given an empty directory at its path', () => {
    describe('When update runs with init', () => {
      it('Then it checks the pin out there', async () => {
        // Arrange
        const { ctx, pinned } = await seedSuper();
        await ctx.fs.mkdir(inWork(ctx, 'lib'));
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { init: true });

        // Assert
        expect(result.entries[0]?.id).toBe(pinned);
      });
    });
  });

  describe('Given a repository under the module directory a', () => {
    describe('When update clones a submodule named a/b', () => {
      it('Then it refuses with SUBMODULE_GIT_DIR_NESTED and nothing is requested', async () => {
        // Arrange
        const seeded = await seedSuper();
        await seeded.ctx.fs.writeUtf8(
          inWork(seeded.ctx, '.gitmodules'),
          `[submodule "a/b"]\n\tpath = lib\n\turl = ${SUB_URL}\n`,
        );
        const moduleA = `${seeded.ctx.layout.gitDir}/modules/a`;
        await seeded.ctx.fs.writeUtf8(`${moduleA}/HEAD`, 'ref: refs/heads/main\n');
        await seeded.ctx.fs.mkdir(`${moduleA}/objects`);
        await seeded.ctx.fs.mkdir(`${moduleA}/refs`);
        const { ctx, requests } = observed(seeded.ctx);
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx, { init: true }));

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b', inside: 'a' });
        expect(requests).toEqual([]);
        expect(await ctx.fs.exists(`${moduleA}/b`)).toBe(false);
      });
    });
  });
});

interface Gitlinks {
  readonly ctx: Context;
  readonly requests: ReadonlyArray<string>;
  readonly pinned: ObjectId;
}

interface Selection {
  /** The text of `.gitmodules`. */
  readonly gitmodules: string;
  readonly config?: string;
  /** Gitlink paths, `lib` alone by default. */
  readonly gitlinks?: ReadonlyArray<string>;
  /** Index entries beside the gitlinks. */
  readonly beside?: (pinned: ObjectId, blob: ObjectId) => ReadonlyArray<IndexEntry>;
}

const rowText = (name: string, path = name, url: string = SUB_URL): string =>
  `[submodule "${name}"]\n\tpath = ${path}\n\turl = ${url}\n`;

const registration = (name: string, lines = `\turl = ${SUB_URL}\n`): string =>
  `[submodule "${name}"]\n${lines}`;

/** A superproject whose index holds a gitlink at each of `gitlinks`, pinned at the remote's tip. */
const seedSelection = async (selection: Selection): Promise<Gitlinks> => {
  const base = await buildSeededContext();
  const remote = await buildSubmoduleRemote(base, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  const pinned = remote.commits.get('main') as ObjectId;
  const blob = (await writeObject(base, {
    type: 'blob',
    id: '' as ObjectId,
    content: ENCODER.encode(selection.gitmodules),
  })) as ObjectId;
  await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  await base.fs.writeUtf8(`${base.layout.workDir}/.gitmodules`, selection.gitmodules);
  const gitlinks = (selection.gitlinks ?? ['lib']).map((path) =>
    entry(path, pinned, FILE_MODE.GITLINK),
  );
  const lock = await acquireIndexLock(base);
  await lock.commit([...gitlinks, ...(selection.beside?.(pinned, blob) ?? [])], 'update');
  await base.fs.writeUtf8(`${base.layout.gitDir}/config`, selection.config ?? '');
  __resetConfigCacheForTests();
  return { ...observed(withTransport(base, remote.transport)), pinned };
};

const pathsOf = ({ entries }: { entries: ReadonlyArray<{ path: string }> }): string[] =>
  entries.map((updated) => updated.path);

const configText = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);

const hasModules = (ctx: Context): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/modules`);

describe('commands/submodule — what update selects', () => {
  describe('Given an inactive submodule with a url', () => {
    describe('When update runs', () => {
      it('Then it is left out and nothing is requested', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: rowText('lib'),
          config: registration('lib', `\turl = ${SUB_URL}\n\tactive = false\n`),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(requests).toEqual([]);
      });
    });
  });

  describe.each([
    { given: 'submodule.<name>.active', config: registration('lib', '\tactive = true\n') },
    { given: 'submodule.active matching', config: '[submodule]\n\tactive = lib\n' },
  ])('Given $given and no url in the config', ({ config }) => {
    describe('When update runs', () => {
      it('Then it clones from the url of .gitmodules', async () => {
        // Arrange
        const { ctx, requests, pinned } = await seedSelection({
          gitmodules: rowText('lib'),
          config,
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ id: pinned, cloned: true });
        expect(requests[0]?.startsWith(SUB_URL)).toBe(true);
      });
    });
  });

  describe('Given a relative url in .gitmodules alone', () => {
    describe('When update runs', () => {
      it('Then it clones from the url resolved against the remote', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: rowText('lib', 'lib', '../sub.git'),
          config: `[remote "origin"]\n\turl = https://remote.example/super.git\n${registration('lib', '\tactive = true\n')}`,
        });
        const sut = submoduleUpdate;

        // Act
        await sut(ctx);

        // Assert
        expect(requests[0]?.startsWith(SUB_URL)).toBe(true);
      });
    });
  });

  describe('Given an active submodule with no url anywhere', () => {
    describe('When update runs', () => {
      it('Then it refuses with INVALID_OPTION and nothing is requested', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: '[submodule "lib"]\n\tpath = lib\n',
          config: registration('lib', '\tactive = true\n'),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.lib.url',
          reason: 'no url in .gitmodules',
        });
        expect(requests).toEqual([]);
      });
    });
  });

  describe('Given rows of .gitmodules in another order than the index', () => {
    describe('When update runs', () => {
      it('Then the entries follow the index', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('b') + rowText('a'),
          config: registration('a') + registration('b'),
          gitlinks: ['a', 'b'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a', 'b']);
      });
    });
  });

  describe.each([
    { given: 'at stage 2 beside a file at stage 3', gitlink: 2, file: 3 },
    { given: 'at stage 3 beside a file at stage 2', gitlink: 3, file: 2 },
  ] as const)('Given an unmerged path, the gitlink $given', ({ gitlink, file }) => {
    const seedUnmerged = () =>
      seedSelection({
        gitmodules: rowText('lib'),
        config: registration('lib'),
        gitlinks: [],
        beside: (pinned, blob) =>
          [
            {
              ...entry('lib', pinned, FILE_MODE.GITLINK),
              flags: { ...STAGE0_FLAGS, stage: gitlink },
            },
            { ...entry('lib', blob, FILE_MODE.REGULAR), flags: { ...STAGE0_FLAGS, stage: file } },
          ].sort((left, right) => left.flags.stage - right.flags.stage),
      });

    describe('When update runs', () => {
      it('Then the path is left out and nothing is requested', async () => {
        // Arrange
        const { ctx, requests } = await seedUnmerged();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(requests).toEqual([]);
      });
    });

    describe('When update runs with init', () => {
      it('Then the path is left out and nothing is requested', async () => {
        // Arrange
        const { ctx, requests } = await seedUnmerged();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { init: true });

        // Assert
        expect(result.entries).toEqual([]);
        expect(requests).toEqual([]);
      });
    });
  });

  describe('Given a gitlink without a row after one with a row', () => {
    const seedSecondUnnamed = () =>
      seedSelection({ gitmodules: rowText('a'), config: '', gitlinks: ['a', 'b'] });

    describe('When update runs with init', () => {
      it('Then it registers the first, refuses the second and requests nothing', async () => {
        // Arrange
        const { ctx, requests } = await seedSecondUnnamed();
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx, { init: true }));

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'b' });
        expect((await readConfig(ctx)).submodule?.get('a')?.url).toBe(SUB_URL);
        expect(requests).toEqual([]);
      });
    });

    describe('When update runs without init', () => {
      it('Then it leaves the gitlink without a row out', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('a'),
          config: registration('a'),
          gitlinks: ['a', 'b'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
      });
    });
  });

  describe('Given a row without a gitlink', () => {
    const seedRowOnly = () => seedSelection({ gitmodules: rowText('lib') + rowText('b') });

    describe('When update runs with init', () => {
      it('Then the row is neither registered nor updated', async () => {
        // Arrange
        const { ctx } = await seedRowOnly();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { init: true });

        // Assert
        expect(pathsOf(result)).toEqual(['lib']);
        expect((await readConfig(ctx)).submodule?.has('b')).toBe(false);
      });
    });

    describe.each([{ paths: ['b'] }, { paths: ['lib', 'b'] }])(
      'When update names $paths with init',
      ({ paths }) => {
        it('Then it refuses with PATHSPEC_NO_MATCH and nothing is done', async () => {
          // Arrange
          const { ctx, requests } = await seedRowOnly();
          const sut = submoduleUpdate;

          // Act
          const result = await refusalOf(sut(ctx, { init: true, paths }));

          // Assert
          expect(result).toEqual({ code: 'PATHSPEC_NO_MATCH', pattern: 'b', patterns: ['b'] });
          expect(await configText(ctx)).toBe('');
          expect(requests).toEqual([]);
          expect(await hasModules(ctx)).toBe(false);
        });
      },
    );
  });

  describe('Given submodules c, b and a and a tracked file k', () => {
    const seedThree = () =>
      seedSelection({
        gitmodules: rowText('c') + rowText('b') + rowText('a'),
        config: registration('a') + registration('b') + registration('c'),
        gitlinks: ['a', 'b', 'c'],
        beside: (_pinned, blob) => [entry('k', blob, FILE_MODE.REGULAR)],
      });

    describe.each([
      { paths: ['k'], selected: [] },
      { paths: ['a', 'k'], selected: ['a'] },
      { paths: ['c', 'b', 'a'], selected: ['a', 'b', 'c'] },
    ])('When update names $paths', ({ paths, selected }) => {
      it('Then it takes the submodules named, in index order', async () => {
        // Arrange
        const { ctx } = await seedThree();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { paths });

        // Assert
        expect(pathsOf(result)).toEqual(selected);
      });
    });
  });

  describe('Given a row without a url after a good one', () => {
    describe('When update runs with init', () => {
      it('Then it refuses before any clone', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: `${rowText('a')}[submodule "b"]\n\tpath = b\n`,
          gitlinks: ['a', 'b'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx, { init: true }));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.b.url',
          reason: 'no url in .gitmodules',
        });
        expect(requests).toEqual([]);
        expect(await hasModules(ctx)).toBe(false);
      });
    });
  });

  describe('Given .gitmodules staged and missing from the work tree', () => {
    describe('When update runs with init', () => {
      it('Then it reads the staged file', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('lib'),
          beside: (_pinned, blob) => [entry('.gitmodules', blob, FILE_MODE.REGULAR)],
        });
        await ctx.fs.rm(inWork(ctx, '.gitmodules'));
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { init: true });

        // Assert
        expect(pathsOf(result)).toEqual(['lib']);
      });
    });
  });

  describe('Given two rows for one path', () => {
    describe('When update runs with init', () => {
      it('Then the last row names the submodule', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('first', 'lib') + rowText('last', 'lib'),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { init: true });

        // Assert
        expect(result.entries.map((updated) => updated.name)).toEqual(['last']);
      });
    });
  });

  describe.each([
    { given: 'a link to an empty directory at the path', at: 'lib', link: 'lib', target: 'real' },
    { given: 'a dangling link at the path', at: 'lib', link: 'lib', target: 'nowhere' },
    { given: 'a link above the path', at: 'libs/lib', link: 'libs', target: 'real' },
  ])('Given $given', ({ at, link, target }) => {
    const seedLinked = async (config: string): Promise<Gitlinks> => {
      const seeded = await seedSelection({
        gitmodules: rowText('lib', at),
        config,
        gitlinks: [at],
      });
      await seeded.ctx.fs.mkdir(inWork(seeded.ctx, 'real'));
      await seeded.ctx.fs.symlink(inWork(seeded.ctx, target), inWork(seeded.ctx, link));
      return seeded;
    };

    describe('When update runs', () => {
      it('Then it refuses with SUBMODULE_PATH_IS_SYMLINK and writes nothing through it', async () => {
        // Arrange
        const { ctx, requests } = await seedLinked(registration('lib'));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'SUBMODULE_PATH_IS_SYMLINK',
          path: at,
          ...(at === link ? {} : { component: link }),
        });
        expect(requests).toEqual([]);
        expect(await hasModules(ctx)).toBe(false);
        expect(await ctx.fs.readdir(inWork(ctx, 'real'))).toEqual([]);
        expect(await ctx.fs.exists(inWork(ctx, 'nowhere'))).toBe(false);
      });
    });

    describe('When update runs with update = none', () => {
      it('Then it answers an entry and does nothing', async () => {
        // Arrange
        const { ctx } = await seedLinked(
          registration('lib', `\turl = ${SUB_URL}\n\tupdate = none\n`),
        );
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ mode: 'none', changed: false });
      });
    });
  });

  describe('Given a link that appears above the second path while the first is cloned', () => {
    describe('When update runs', () => {
      it('Then the second is refused', async () => {
        // Arrange
        const seeded = await seedSelection({
          gitmodules: rowText('a', 'libs/a') + rowText('b', 'libs/b'),
          config: registration('a') + registration('b'),
          gitlinks: ['libs/a', 'libs/b'],
        });
        await seeded.ctx.fs.mkdir(inWork(seeded.ctx, 'real'));
        let linked = false;
        const transport: HttpTransport = {
          request: async (request) => {
            if (!linked) {
              linked = true;
              await seeded.ctx.fs.symlink(inWork(seeded.ctx, 'real'), inWork(seeded.ctx, 'libs'));
            }
            return seeded.ctx.transport.request(request);
          },
        };
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(withTransport(seeded.ctx, transport)));

        // Assert
        expect(result).toEqual({
          code: 'SUBMODULE_PATH_IS_SYMLINK',
          path: 'libs/b',
          component: 'libs',
        });
      });
    });
  });
});

describe('commands/submodule — a valueless url and init', () => {
  describe('Given submodule.lib.url without a value', () => {
    describe('When update runs with init', () => {
      it('Then it refuses with CONFIG_MISSING_VALUE and writes nothing', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: rowText('lib'),
          config: VALUELESS_URL_CONFIG,
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx, { init: true }));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.lib.url',
          line: VALUELESS_URL_LINE,
          source: `${ctx.layout.gitDir}/config`,
        });
        expect(await configText(ctx)).toBe(VALUELESS_URL_CONFIG);
        expect(requests).toEqual([]);
      });
    });
  });
});

const gitfileOf = (ctx: Context, path: string): string => inWork(ctx, `${path}/.git`);

const moduleDirOf = (ctx: Context, name: string): string => `${ctx.layout.gitDir}/modules/${name}`;

const moduleContext = (ctx: Context, name: string, path = name): Context =>
  deriveSubmoduleCloneContext(ctx, name, path as FilePath);

const readHead = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${moduleDirOf(ctx, name)}/HEAD`);

/** `ctx` whose transport runs `before` ahead of every request it forwards. */
const interrupted = (ctx: Context, before: (url: string) => Promise<void>): Context =>
  withTransport(ctx, {
    request: async (request) => {
      await before(request.url);
      return ctx.transport.request(request);
    },
  });

/** `lib` registered and checked out by a first update. */
const seedCheckedOut = async (path = 'lib'): Promise<Gitlinks> => {
  const seeded = await seedSelection({
    gitmodules: rowText('lib', path),
    config: registration('lib'),
    gitlinks: [path],
  });
  await submoduleUpdate(seeded.ctx);
  return seeded;
};

const CHECKED_OUT = { mode: 'checkout', changed: true, cloned: false } as const;

describe('commands/submodule — update checks out where .git is missing', () => {
  describe.each([
    {
      given: '.git alone removed',
      path: 'lib',
      remove: (ctx: Context) => ctx.fs.rm(gitfileOf(ctx, 'lib')),
    },
    {
      given: 'the directory removed',
      path: 'lib',
      remove: (ctx: Context) => ctx.fs.rmRecursive(inWork(ctx, 'lib')),
    },
    {
      given: 'the parent of a path three directories deep removed',
      path: 'x/y/lib',
      remove: (ctx: Context) => ctx.fs.rmRecursive(inWork(ctx, 'x')),
    },
    {
      given: '.git and the index of the module removed',
      path: 'lib',
      remove: async (ctx: Context) => {
        await ctx.fs.rm(gitfileOf(ctx, 'lib'));
        await ctx.fs.rm(`${moduleDirOf(ctx, 'lib')}/index`);
      },
    },
  ])('Given $given', ({ path, remove }) => {
    describe('When update runs again', () => {
      it('Then it writes .git and core.worktree and checks the pin out', async () => {
        // Arrange
        const { ctx, pinned, requests } = await seedCheckedOut(path);
        const gitfile = await ctx.fs.readUtf8(gitfileOf(ctx, path));
        await remove(ctx);
        const requested = requests.length;
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([{ name: 'lib', path, id: pinned, ...CHECKED_OUT }]);
        expect(await ctx.fs.readUtf8(gitfileOf(ctx, path))).toBe(gitfile);
        expect(await ctx.fs.readUtf8(inWork(ctx, `${path}/lib.txt`))).toBe('lib v1\n');
        const config = await ctx.fs.readUtf8(`${moduleDirOf(ctx, 'lib')}/config`);
        expect(config).toContain('worktree = ');
        expect(requests.length).toBe(requested);
      });
    });
  });

  describe('Given .git removed, a file edited, one untracked and one staged', () => {
    describe('When update runs', () => {
      it('Then the edited file is rewritten and the two others are kept', async () => {
        // Arrange
        const { ctx } = await seedCheckedOut();
        const child = moduleContext(ctx, 'lib');
        await ctx.fs.writeUtf8(inWork(ctx, 'lib/staged'), 'staged\n');
        await add(child, ['staged']);
        await ctx.fs.writeUtf8(inWork(ctx, 'lib/z'), 'z\n');
        await ctx.fs.writeUtf8(inWork(ctx, 'lib/lib.txt'), 'edited\n');
        await ctx.fs.rm(gitfileOf(ctx, 'lib'));
        const sut = submoduleUpdate;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.readUtf8(inWork(ctx, 'lib/lib.txt'))).toBe('lib v1\n');
        expect(await ctx.fs.readUtf8(inWork(ctx, 'lib/z'))).toBe('z\n');
        expect(await ctx.fs.readUtf8(inWork(ctx, 'lib/staged'))).toBe('staged\n');
      });
    });
  });

  describe('Given update = none and .git removed', () => {
    const seedNone = async () => {
      const seeded = await seedCheckedOut();
      await seeded.ctx.fs.rm(gitfileOf(seeded.ctx, 'lib'));
      await seeded.ctx.fs.writeUtf8(
        `${seeded.ctx.layout.gitDir}/config`,
        registration('lib', `\turl = ${SUB_URL}\n\tupdate = none\n`),
      );
      __resetConfigCacheForTests();
      return seeded;
    };

    describe('When update runs', () => {
      it('Then it answers an entry and writes no .git', async () => {
        // Arrange
        const { ctx } = await seedNone();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ mode: 'none', changed: false, cloned: false });
        expect(await ctx.fs.exists(gitfileOf(ctx, 'lib'))).toBe(false);
      });
    });

    describe('When update runs with mode checkout', () => {
      it('Then it checks the pin out', async () => {
        // Arrange
        const { ctx } = await seedNone();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { mode: 'checkout' });

        // Assert
        expect(result.entries[0]).toMatchObject(CHECKED_OUT);
        expect(await ctx.fs.exists(gitfileOf(ctx, 'lib'))).toBe(true);
      });
    });
  });

  describe.each(['merge', 'rebase'] as const)(
    'Given a module on a branch of its own without .git and update = %s',
    (mode) => {
      describe('When update runs', () => {
        it('Then HEAD is detached at the pin and the branch is kept', async () => {
          // Arrange
          const { ctx, m2 } = await seedDivergent(mode);
          const child = moduleContext(ctx, 'lib');
          const branch = await resolveRef(child, 'refs/heads/main' as RefName);
          await ctx.fs.rm(gitfileOf(ctx, 'lib'));
          const sut = submoduleUpdate;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.entries[0]).toMatchObject(CHECKED_OUT);
          expect(await readHead(ctx, 'lib')).toBe(`${m2}\n`);
          expect(await resolveRef(child, 'refs/heads/main' as RefName)).toBe(branch);
          expect(await ctx.fs.readUtf8(inWork(ctx, 'lib/a.txt'))).toBe('a only\n');
        });
      });
    },
  );

  describe.each([
    { given: 'update = merge configured', lines: '\tupdate = merge\n', mode: undefined },
    { given: 'update = rebase configured', lines: '\tupdate = rebase\n', mode: undefined },
    { given: 'the mode merge', lines: '', mode: 'merge' as const },
    { given: 'the mode rebase', lines: '', mode: 'rebase' as const },
  ])('Given a submodule never cloned and $given', ({ lines, mode }) => {
    describe('When update runs', () => {
      it('Then HEAD is detached at the pin', async () => {
        // Arrange
        const { ctx, pinned } = await seedSelection({
          gitmodules: rowText('lib'),
          config: registration('lib', `\turl = ${SUB_URL}\n${lines}`),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, mode === undefined ? {} : { mode });

        // Assert
        expect(result.entries[0]).toMatchObject({ mode: 'checkout', changed: true, cloned: true });
        expect(await readHead(ctx, 'lib')).toBe(`${pinned}\n`);
      });
    });
  });
});

/** The module of `lib` as a second repository at `dir`, its `HEAD` on a branch of its own. */
const seedOwnRepository = async (ctx: Context, dir: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${dir}/HEAD`, 'ref: refs/heads/own\n');
  await ctx.fs.mkdir(`${dir}/objects`);
  await ctx.fs.mkdir(`${dir}/refs`);
};

describe('commands/submodule — update works in the repository .git leads to', () => {
  describe.each([
    {
      given: 'a .git file that names a missing directory',
      spoil: (ctx: Context) => ctx.fs.writeUtf8(gitfileOf(ctx, 'lib'), 'gitdir: ../nowhere\n'),
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'lib/.git' },
    },
    {
      given: 'a .git file that is garbage',
      spoil: (ctx: Context) => ctx.fs.writeUtf8(gitfileOf(ctx, 'lib'), 'garbage\n'),
      refusal: { code: 'NOT_A_REPOSITORY', path: 'lib/.git' },
    },
    {
      given: 'an empty directory for .git',
      spoil: async (ctx: Context) => {
        await ctx.fs.rm(gitfileOf(ctx, 'lib'));
        await ctx.fs.mkdir(gitfileOf(ctx, 'lib'));
      },
      refusal: { code: 'NOT_A_REPOSITORY', path: 'lib/.git' },
    },
    {
      given: 'a .git file that leads outside what the file system reaches',
      spoil: (ctx: Context) => ctx.fs.writeUtf8(gitfileOf(ctx, 'lib'), 'gitdir: /elsewhere\n'),
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'lib/.git' },
    },
    {
      given: 'a link for .git that leads outside what the file system reaches',
      spoil: async (ctx: Context) => {
        await ctx.fs.rm(gitfileOf(ctx, 'lib'));
        await ctx.fs.symlink('/elsewhere', gitfileOf(ctx, 'lib'));
      },
      refusal: { code: 'NOT_A_REPOSITORY', path: 'lib/.git' },
    },
  ])('Given $given', ({ spoil, refusal }) => {
    describe('When update runs', () => {
      it('Then it refuses and moves nothing', async () => {
        // Arrange
        const { ctx, pinned } = await seedCheckedOut();
        await spoil(ctx);
        await ctx.fs.writeUtf8(inWork(ctx, 'lib/lib.txt'), 'edited\n');
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(refusal);
        expect(await readHead(ctx, 'lib')).toBe(`${pinned}\n`);
        expect(await ctx.fs.readUtf8(inWork(ctx, 'lib/lib.txt'))).toBe('edited\n');
      });
    });
  });

  describe('Given a .git file that names the module of another submodule', () => {
    describe('When update runs', () => {
      it('Then it works in that module, whose work tree now names the path', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('a') + rowText('b'),
          config: registration('a') + registration('b'),
          gitlinks: ['a', 'b'],
        });
        await submoduleUpdate(ctx);
        await ctx.fs.writeUtf8(`${moduleDirOf(ctx, 'b')}/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.writeUtf8(gitfileOf(ctx, 'a'), 'gitdir: ../.git/modules/b\n');
        const sut = submoduleUpdate;

        // Act
        await sut(ctx, { paths: ['a'] });

        // Assert
        const config = await ctx.fs.readUtf8(`${moduleDirOf(ctx, 'b')}/config`);
        expect(config).toContain('worktree = ../../../a\n');
      });
    });
  });

  describe.each(['checkout', 'merge', 'rebase'] as const)(
    'Given a module on a branch at the pin and the mode %s',
    (mode) => {
      describe('When update runs', () => {
        it('Then HEAD stays on the branch', async () => {
          // Arrange
          const { ctx } = await seedCheckedOut();
          await ctx.fs.writeUtf8(`${moduleDirOf(ctx, 'lib')}/HEAD`, 'ref: refs/heads/main\n');
          const sut = submoduleUpdate;

          // Act
          const result = await sut(ctx, { mode });

          // Assert
          expect(result.entries[0]).toMatchObject({ mode, changed: false });
          expect(await readHead(ctx, 'lib')).toBe('ref: refs/heads/main\n');
        });
      });
    },
  );

  describe.each([
    { given: 'a core.worktree naming another directory', lines: '\tworktree = ../../../x\n' },
    { given: 'no core.worktree', lines: '' },
  ])('Given $given in a module checked out at the pin', ({ lines }) => {
    describe('When update runs', () => {
      it('Then a recorded work tree names the path and an unset one stays unset', async () => {
        // Arrange
        const { ctx } = await seedCheckedOut();
        const config = `${moduleDirOf(ctx, 'lib')}/config`;
        const before = await ctx.fs.readUtf8(config);
        const recorded = before.replace(/\tworktree = .*\n/, lines);
        await ctx.fs.writeUtf8(config, recorded);
        __resetConfigCacheForTests();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ changed: false });
        expect(await ctx.fs.readUtf8(config)).toBe(lines === '' ? recorded : before);
      });
    });
  });

  describe('Given a repository without the pin at the path of a submodule never cloned', () => {
    describe('When update runs', () => {
      it('Then it refuses with OBJECT_NOT_FOUND and clones nothing', async () => {
        // Arrange
        const { ctx, pinned, requests } = await seedSelection({
          gitmodules: rowText('lib'),
          config: registration('lib'),
        });
        await seedOwnRepository(ctx, gitfileOf(ctx, 'lib'));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'OBJECT_NOT_FOUND', id: pinned });
        expect(requests).toEqual([]);
        expect(await hasModules(ctx)).toBe(false);
      });
    });
  });

  describe('Given a name that ends in a CR, its .git file read back without it', () => {
    describe('When update runs, twice', () => {
      it('Then it refuses both times and leaves .git and the module', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('a\r', 'p'),
          config: registration('a\r'),
          gitlinks: ['p'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = [await refusalOf(sut(ctx)), await refusalOf(sut(ctx))];

        // Assert
        const refusal = { code: 'GITFILE_NOT_A_REPOSITORY', path: 'p/.git' };
        expect(result).toEqual([refusal, refusal]);
        expect(await ctx.fs.readdir(inWork(ctx, 'p'))).toHaveLength(1);
        expect(await ctx.fs.exists(`${moduleDirOf(ctx, 'a\r')}/HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a .git file read back as the module of a shorter name', () => {
    describe('When update runs', () => {
      it('Then it checks out forced in that module', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('a') + rowText('a\r', 'p'),
          config: registration('a') + registration('a\r'),
          gitlinks: ['a', 'p'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries[1]).toMatchObject({ cloned: true, changed: true });
        expect(await ctx.fs.readUtf8(inWork(ctx, 'p/lib.txt'))).toBe('lib v1\n');
        const config = await ctx.fs.readUtf8(`${moduleDirOf(ctx, 'a')}/config`);
        expect(config).toContain('worktree = ../../../p\n');
      });
    });
  });
});

const NOWHERE = 'https://nowhere.example/sub.git';

/** `a`, `b` and `c`, registered; `urls` overrides the url one of them is registered under. */
const seedTrio = (urls: Readonly<Record<string, string>> = {}): Promise<Gitlinks> =>
  seedSelection({
    gitmodules: rowText('a') + rowText('b') + rowText('c'),
    config: ['a', 'b', 'c']
      .map((name) => registration(name, `\turl = ${urls[name] ?? SUB_URL}\n`))
      .join(''),
    gitlinks: ['a', 'b', 'c'],
  });

const failingFor = (ctx: Context, failure: () => Error): Context =>
  interrupted(ctx, async (url) => {
    if (url.startsWith(NOWHERE)) throw failure();
  });

const isCheckedOutAt = async (ctx: Context, path: string): Promise<boolean> =>
  ctx.fs.exists(inWork(ctx, `${path}/lib.txt`));

const hasGitfile = (ctx: Context, path: string): Promise<boolean> =>
  ctx.fs.exists(gitfileOf(ctx, path));

/** The same repository, its work tree spelled through a link to it. */
const namedThroughALink = async (ctx: Context): Promise<Context> => {
  const workDir = inWork(ctx, 'lk');
  await ctx.fs.symlink('.', workDir);
  return { ...ctx, cwd: workDir, layout: { ...ctx.layout, workDir, gitDir: `${workDir}/.git` } };
};

/**
 * `ctx` running `meddle` once, when `b` is first requested: `a` is laid down by then. Its url,
 * `NOWHERE`, is served from the reachable remote.
 */
const meddlingBeforeB = (ctx: Context, meddle: () => Promise<void>): Context => {
  let pending = true;
  return withTransport(ctx, {
    request: async (request) => {
      if (pending && request.url.startsWith(NOWHERE)) {
        pending = false;
        await meddle();
      }
      return ctx.transport.request({ ...request, url: request.url.replace(NOWHERE, SUB_URL) });
    },
  });
};

describe('commands/submodule — update in two passes', () => {
  describe('Given a second url that answers with an error', () => {
    describe('When update runs', () => {
      it('Then the others are cloned, none is checked out and the error is thrown', async () => {
        // Arrange
        const seeded = await seedTrio({ b: NOWHERE });
        const ctx = failingFor(seeded.ctx, () => unsupportedOperation('clone', 'b'));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'UNSUPPORTED_OPERATION', operation: 'clone', reason: 'b' });
        expect([await hasGitfile(ctx, 'a'), await hasGitfile(ctx, 'c')]).toEqual([true, true]);
        expect([await isCheckedOutAt(ctx, 'a'), await isCheckedOutAt(ctx, 'c')]).toEqual([
          false,
          false,
        ]);
      });
    });
  });

  describe.each([
    { given: 'an abort', failure: operationAborted },
    { given: 'an error that is not one of the library', failure: () => new Error('boom') },
  ])('Given $given from the second url', ({ failure }) => {
    describe('When update runs', () => {
      it('Then it stops there', async () => {
        // Arrange
        const seeded = await seedTrio({ b: NOWHERE });
        const thrown = failure();
        const ctx = failingFor(seeded.ctx, () => thrown);
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx).catch((error: unknown) => error);

        // Assert
        expect(result).toBe(thrown);
        expect(await hasGitfile(ctx, 'c')).toBe(false);
      });
    });
  });

  describe('Given two submodules that cannot be laid down', () => {
    describe('When update runs', () => {
      it('Then the first refusal is thrown once the third is cloned', async () => {
        // Arrange
        const seeded = await seedTrio({ b: NOWHERE });
        await seeded.ctx.fs.writeUtf8(inWork(seeded.ctx, 'a/local'), 'local\n');
        const ctx = failingFor(seeded.ctx, () => unsupportedOperation('clone', 'b'));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'TARGET_DIRECTORY_NOT_EMPTY', path: 'a' });
        expect(await hasGitfile(ctx, 'c')).toBe(true);
      });
    });
  });

  describe('Given a file that appears in the first path while the second is cloned', () => {
    describe('When update runs', () => {
      it('Then the file is kept, the second is checked out and the refusal is thrown', async () => {
        // Arrange
        const seeded = await seedTrio({ b: NOWHERE });
        const ctx = meddlingBeforeB(seeded.ctx, () =>
          seeded.ctx.fs.writeUtf8(inWork(seeded.ctx, 'a/lib.txt'), 'mine\n'),
        );
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['lib.txt'],
        });
        expect(await ctx.fs.readUtf8(inWork(ctx, 'a/lib.txt'))).toBe('mine\n');
        expect([await isCheckedOutAt(ctx, 'b'), await isCheckedOutAt(ctx, 'c')]).toEqual([
          true,
          true,
        ]);
      });
    });
  });

  describe('Given a work tree named through a link and a file that appears in the first path while the second is cloned', () => {
    describe('When update runs', () => {
      it('Then the file is kept and the refusal is thrown', async () => {
        // Arrange
        const seeded = await seedTrio({ b: NOWHERE });
        const linked = await namedThroughALink(seeded.ctx);
        const ctx = meddlingBeforeB(linked, () =>
          linked.fs.writeUtf8(inWork(linked, 'a/lib.txt'), 'mine\n'),
        );
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['lib.txt'],
        });
        expect(await ctx.fs.readUtf8(inWork(ctx, 'a/lib.txt'))).toBe('mine\n');
      });
    });
  });

  describe.each([
    {
      given: 'a link that takes the place of the first path',
      meddle: async (ctx: Context) => {
        await ctx.fs.rmRecursive(inWork(ctx, 'a'));
        await ctx.fs.mkdir(inWork(ctx, 'real'));
        await ctx.fs.symlink(inWork(ctx, 'real'), inWork(ctx, 'a'));
      },
      refusal: { code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'a' },
    },
    {
      given: 'a .git that goes away from the first path',
      meddle: (ctx: Context) => ctx.fs.rm(gitfileOf(ctx, 'a')),
      refusal: { code: 'NOT_A_REPOSITORY', path: 'a/.git' },
    },
  ])('Given $given while the second is cloned', ({ meddle, refusal }) => {
    describe('When update runs', () => {
      it('Then the second pass refuses it and stops there', async () => {
        // Arrange
        const seeded = await seedTrio({ b: NOWHERE });
        const ctx = meddlingBeforeB(seeded.ctx, () => meddle(seeded.ctx));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(refusal);
        expect([await isCheckedOutAt(ctx, 'b'), await isCheckedOutAt(ctx, 'c')]).toEqual([
          false,
          false,
        ]);
      });
    });
  });

  describe('Given a first pin that the module does not hold', () => {
    describe('When update runs', () => {
      it('Then the second pass stops at once', async () => {
        // Arrange
        const { ctx, pinned } = await seedSelection({
          gitmodules: rowText('a') + rowText('b'),
          config: registration('a') + registration('b'),
          gitlinks: [],
          beside: (tip) => [
            entry('a', BOGUS_OID, FILE_MODE.GITLINK),
            entry('b', tip, FILE_MODE.GITLINK),
          ],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'OBJECT_NOT_FOUND', id: BOGUS_OID });
        expect(pinned).not.toBe(BOGUS_OID);
        expect(await hasGitfile(ctx, 'b')).toBe(true);
        expect(await isCheckedOutAt(ctx, 'b')).toBe(false);
      });
    });
  });

  describe('Given a submodule with update = none between two others', () => {
    describe('When update runs', () => {
      it('Then its entry keeps its place in the order', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('a') + rowText('b') + rowText('c'),
          config:
            registration('a') +
            registration('b', `\turl = ${SUB_URL}\n\tupdate = none\n`) +
            registration('c'),
          gitlinks: ['a', 'b', 'c'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries.map((e) => [e.path, e.mode, e.changed, e.cloned])).toEqual([
          ['a', 'checkout', true, true],
          ['b', 'none', false, false],
          ['c', 'checkout', true, true],
        ]);
      });
    });
  });

  describe.each([
    {
      given: 'a file at the path',
      block: (ctx: Context) => ctx.fs.writeUtf8(inWork(ctx, 'x/lib'), 'file\n'),
      indexKept: false,
    },
    {
      given: 'a file above the path',
      block: (ctx: Context) => ctx.fs.writeUtf8(inWork(ctx, 'x'), 'file\n'),
      indexKept: true,
    },
  ])('Given a module that is there and $given', ({ block, indexKept }) => {
    describe('When update runs', () => {
      it('Then it refuses with NOT_A_DIRECTORY', async () => {
        // Arrange
        const { ctx } = await seedCheckedOut('x/lib');
        await ctx.fs.rmRecursive(inWork(ctx, 'x'));
        if (!indexKept) await ctx.fs.mkdir(inWork(ctx, 'x'));
        await block(ctx);
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'NOT_A_DIRECTORY' });
        expect(await ctx.fs.exists(`${moduleDirOf(ctx, 'lib')}/index`)).toBe(indexKept);
      });
    });
  });

  describe('Given a module that is there and a repository under the first part of its name', () => {
    describe('When update runs', () => {
      it('Then it refuses with SUBMODULE_GIT_DIR_NESTED and writes no .git', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('n/lib', 'lib'),
          config: registration('n/lib'),
        });
        await submoduleUpdate(ctx);
        await ctx.fs.rm(gitfileOf(ctx, 'lib'));
        await seedOwnRepository(ctx, moduleDirOf(ctx, 'n'));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'n/lib', inside: 'n' });
        expect(await hasGitfile(ctx, 'lib')).toBe(false);
      });
    });
  });
});

describe('commands/submodule — the update modes update reads', () => {
  const refused = `${rowText('b')}\tupdate = !x\n`;

  describe('Given an update mode git refuses on a row of no gitlink', () => {
    describe('When update has another submodule to look up', () => {
      it('Then it refuses before anything is requested', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: rowText('lib') + refused,
          config: registration('lib'),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_OPTION',
          option: 'submodule.b.update',
          reason: "invalid value '!x'",
        });
        expect(requests).toEqual([]);
      });
    });

    describe('When a url without a value follows another row', () => {
      it('Then it refuses before anything is requested', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: `${rowText('lib')}[submodule "b"]\n\turl\n`,
          config: registration('lib'),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'submodule.b.url' });
        expect(requests).toEqual([]);
      });
    });

    describe('When update has none to look up', () => {
      it('Then it has nothing to do', async () => {
        // Arrange
        const { ctx } = await seedSelection({ gitmodules: refused, gitlinks: [] });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([]);
      });
    });
  });

  describe('Given an inactive submodule', () => {
    describe.each([
      { mode: 'none', reported: ['none'] },
      { mode: 'merge', reported: [] },
      { mode: '!x', reported: [] },
    ])('When update reads $mode from its config', ({ mode, reported }) => {
      it('Then only none is answered before activity is asked', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: rowText('lib'),
          config: registration('lib', `\tactive = false\n\tupdate = ${mode}\n`),
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries.map((entry) => entry.mode)).toEqual(reported);
        expect(requests).toEqual([]);
      });
    });
  });
});

/** `lib` checked out on `main`, one commit of its own past the pin. */
const seedAhead = async (): Promise<{ ctx: Context; ahead: ObjectId }> => {
  const { ctx, pinned } = await seedCheckedOut();
  const child = moduleContext(ctx, 'lib');
  const known = await readObject(child, pinned);
  if (known.type !== 'commit') throw new Error('expected a commit at the pin');
  const own = { ...known.data, parents: [pinned], message: 'own' };
  const ahead = (await writeObject(child, {
    type: 'commit',
    id: '' as ObjectId,
    data: own,
  })) as ObjectId;
  await ctx.fs.writeUtf8(`${moduleDirOf(ctx, 'lib')}/refs/heads/main`, `${ahead}\n`);
  await ctx.fs.writeUtf8(`${moduleDirOf(ctx, 'lib')}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.append(
    `${moduleDirOf(ctx, 'lib')}/config`,
    encode(`[user]\n\tname = ${IDENTITY.name}\n\temail = ${IDENTITY.email}\n`),
  );
  __resetConfigCacheForTests();
  return { ctx, ahead };
};

describe('commands/submodule — update over a branch past the pin', () => {
  describe.each(['merge', 'rebase'] as const)('Given a branch that holds the pin', (mode) => {
    describe(`When update runs with ${mode}`, () => {
      it('Then nothing moves and it says so', async () => {
        // Arrange
        const { ctx, ahead } = await seedAhead();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx, { mode });

        // Assert
        expect(result.entries[0]).toMatchObject({ mode, changed: false, cloned: false });
        expect(await resolveRef(moduleContext(ctx, 'lib'), 'HEAD' as RefName)).toBe(ahead);
      });
    });
  });
});

describe('commands/submodule — a key git refuses stops update at once', () => {
  describe.each([
    {
      given: 'an update without a value',
      gitmodules: rowText('b'),
      config: registration('b', `\turl = ${SUB_URL}\n\tupdate\n`),
      refusal: { code: 'CONFIG_MISSING_VALUE', key: 'submodule.b.update' },
    },
    {
      given: 'no url anywhere',
      gitmodules: '[submodule "b"]\n\tpath = b\n',
      config: registration('b', '\tactive = true\n'),
      refusal: { code: 'INVALID_OPTION', option: 'submodule.b.url' },
    },
  ])('Given the second of three submodules with $given', ({ gitmodules, config, refusal }) => {
    describe('When update runs', () => {
      it('Then the third is not cloned', async () => {
        // Arrange
        const { ctx } = await seedSelection({
          gitmodules: rowText('a') + gitmodules + rowText('c'),
          config: registration('a') + config + registration('c'),
          gitlinks: ['a', 'b', 'c'],
        });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toMatchObject(refusal);
        expect(await ctx.fs.exists(moduleDirOf(ctx, 'a'))).toBe(true);
        expect(await ctx.fs.exists(moduleDirOf(ctx, 'c'))).toBe(false);
      });
    });
  });
});

describe('commands/submodule — update where the module goes', () => {
  describe('Given the module of a longer name there, with a commit of its own', () => {
    describe('When update runs and the url answers nothing', () => {
      it('Then nothing is requested and that module stands', async () => {
        // Arrange
        const seeded = await seedSelection({
          gitmodules: rowText('a/b', '1'),
          config: registration('a/b') + registration('a'),
          gitlinks: ['1', '2'],
        });
        await submoduleUpdate(seeded.ctx);
        const own = `${moduleDirOf(seeded.ctx, 'a/b')}/refs/heads/own`;
        await seeded.ctx.fs.writeUtf8(own, `${seeded.pinned}\n`);
        await seeded.ctx.fs.writeUtf8(
          inWork(seeded.ctx, '.gitmodules'),
          rowText('a/b', '1') + rowText('a', '2'),
        );
        const { ctx, requests } = observed(failingFor(seeded.ctx, () => new Error('no answer')));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: '2/.git' });
        expect(requests).toEqual([]);
        expect(await ctx.fs.readUtf8(own)).toBe(`${seeded.pinned}\n`);
      });
    });
  });

  describe('Given an empty directory there', () => {
    describe('When update runs', () => {
      it('Then .git is written over it and refused as no repository', async () => {
        // Arrange
        const { ctx, requests } = await seedSelection({
          gitmodules: rowText('lib'),
          config: registration('lib'),
        });
        await ctx.fs.mkdir(moduleDirOf(ctx, 'lib'));
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'lib/.git' });
        expect(requests).toEqual([]);
        expect(await ctx.fs.readUtf8(gitfileOf(ctx, 'lib'))).toBe('gitdir: ../.git/modules/lib\n');
        expect(await ctx.fs.readdir(moduleDirOf(ctx, 'lib'))).toHaveLength(1);
      });
    });
  });
});

/**
 * `lib` checked out, its directory then emptied, the lock of its repository held and the
 * superproject told not to wait for it. `recorded` keeps `core.worktree` in that repository.
 */
const seedEmptiedUnderLock = async ({ recorded }: { readonly recorded: boolean }) => {
  const seeded = await seedCheckedOut();
  const warnings: string[] = [];
  const ctx: Context = {
    ...seeded.ctx,
    logger: { warn: (message) => warnings.push(message) },
  };
  await ctx.fs.rmRecursive(inWork(ctx, 'lib'));
  await ctx.fs.mkdir(inWork(ctx, 'lib'));
  const moduleConfig = `${moduleDirOf(ctx, 'lib')}/config`;
  const written = await ctx.fs.readUtf8(moduleConfig);
  const config = recorded ? written : written.replace(/\tworktree = .*\n/, '');
  await ctx.fs.writeUtf8(moduleConfig, config);
  await ctx.fs.writeUtf8(`${moduleConfig}.lock`, '');
  const superConfig = `${ctx.layout.gitDir}/config`;
  const superText = await ctx.fs.readUtf8(superConfig);
  await ctx.fs.writeUtf8(superConfig, `${superText}${NO_WAIT}`);
  __resetConfigCacheForTests();
  return { ...seeded, ctx, warnings, moduleConfig, config };
};

/** `ctx` whose file system refuses to write the file at `refused`. */
const unwritableAt = (ctx: Context, refused: string): Context => ({
  ...ctx,
  fs: {
    ...ctx.fs,
    write: async (path, data, options) => {
      if (path === refused) throw permissionDenied(path);
      return ctx.fs.write(path, data, options);
    },
  },
});

describe('commands/submodule — update over a locked module', () => {
  describe('Given an emptied path and a module that records no work tree', () => {
    describe('When update runs', () => {
      it('Then it checks the pin out, warns and leaves the config', async () => {
        // Arrange
        const { ctx, pinned, warnings, moduleConfig, config } = await seedEmptiedUnderLock({
          recorded: false,
        });
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([{ name: 'lib', path: 'lib', id: pinned, ...CHECKED_OUT }]);
        expect(await ctx.fs.readUtf8(inWork(ctx, 'lib/lib.txt'))).toBe('lib v1\n');
        expect(await ctx.fs.readUtf8(moduleConfig)).toBe(config);
        expect(warnings).toEqual(['core.worktree of the submodule is not recorded']);
      });
    });

    describe('When update runs and .git cannot be written', () => {
      it('Then it refuses the gitfile', async () => {
        // Arrange
        const { ctx } = await seedEmptiedUnderLock({ recorded: false });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(unwritableAt(ctx, gitfileOf(ctx, 'lib'))));

        // Assert
        expect(result).toEqual({ code: 'PERMISSION_DENIED', path: gitfileOf(ctx, 'lib') });
      });
    });
  });

  describe('Given an emptied path and a module that records its work tree', () => {
    describe('When update runs', () => {
      it('Then it refuses the locked config and checks nothing out', async () => {
        // Arrange
        const { ctx, moduleConfig } = await seedEmptiedUnderLock({ recorded: true });
        const sut = submoduleUpdate;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${moduleConfig}.lock`,
        });
        expect(await ctx.fs.exists(inWork(ctx, 'lib/lib.txt'))).toBe(false);
      });
    });
  });
});

describe('commands/submodule — update of a module with a lock timeout of its own', () => {
  describe('Given a module that records its work tree and a bad timeout', () => {
    describe('When update runs', () => {
      it('Then it returns: the timeout of the superproject counts', async () => {
        // Arrange
        const { ctx, pinned } = await seedCheckedOut();
        const moduleConfig = `${moduleDirOf(ctx, 'lib')}/config`;
        const written = await ctx.fs.readUtf8(moduleConfig);
        await ctx.fs.writeUtf8(moduleConfig, `${written}[core]\n\tconfigLockTimeout = abc\n`);
        __resetConfigCacheForTests();
        const sut = submoduleUpdate;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(written).toContain('\tworktree = ');
        expect(result.entries.map(({ name, id }) => ({ name, id }))).toEqual([
          { name: 'lib', id: pinned },
        ]);
      });
    });
  });
});
