/// <reference lib="dom" />
/**
 * Scenario 1 — OPFS round-trip, asserted per git operation.
 *
 * Given an OPFS root with a working file,
 * When init → add → commit → status run in one browser evaluation,
 * Then each operation's result is asserted under its own step, so a failure
 *   names the exact git operation that broke instead of a trailing aggregate.
 */

import type { Page } from '@playwright/test';
import { buildSeededContext } from '../unit/application/primitives/fixtures.ts';
import { buildSyntheticPack, type EntrySpec } from '../unit/application/primitives/pack-fixture.ts';
import { expect, runOpfsRoundTrip, test, waitForTsgitReady } from './fixtures.js';

// Playwright's WebKit headless build does not expose
// navigator.storage.getDirectory (OPFS works in production Safari but is
// gated off in the test browser). Skip OPFS-dependent scenarios on webkit;
// SubtleCrypto + DecompressionStream coverage still runs there.
test.describe('OPFS round-trip', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given an OPFS root, When init→add→commit→status run, Then each operation passes on its own step', async ({
    readyPage,
  }) => {
    const result = await runOpfsRoundTrip(readyPage, '__tsgit', 'first browser commit');

    await test.step('init reports the main branch on a non-bare repo', () => {
      expect(result.init.initialBranch).toBe('main');
      expect(result.init.bare).toBe(false);
    });

    await test.step('add stages a.txt', () => {
      expect(result.add.added).toContain('a.txt');
    });

    await test.step('commit writes a 40-hex id on refs/heads/main', () => {
      expect(result.commit.id).toMatch(/^[0-9a-f]{40}$/);
      expect(result.commit.branch).toBe('refs/heads/main');
    });

    await test.step('status reports a clean, attached tree on refs/heads/main', () => {
      expect(result.status.clean).toBe(true);
      expect(result.status.branch).toBe('refs/heads/main');
      expect(result.status.detached).toBe(false);
      expect(result.status.changes).toEqual([]);
      expect(result.status.untracked).toEqual([]);
    });
  });
});

// Local typing aid for the surface these three cases drive — not a shared
// contract; the real class lives in src/adapters/browser/browser-file-system.ts.
interface OpfsFs {
  mkdir(path: string): Promise<void>;
  write(path: string, data: Uint8Array): Promise<void>;
  writeExclusive(path: string, data: Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  readdir(path: string): Promise<ReadonlyArray<{ name: string }>>;
  rename(src: string, dst: string): Promise<void>;
  stat(path: string): Promise<{ isDirectory: boolean; mtimeMs: number }>;
  exists(path: string): Promise<boolean>;
  lexists(path: string): Promise<boolean>;
  rm(path: string): Promise<void>;
  rmRecursive(path: string): Promise<void>;
}

test.describe('OPFS directory-occupant refusals', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given a directory occupying the target path, When writeExclusive, Then it throws FILE_EXISTS against real OPFS', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());

      await sut.mkdir('occupant-1');
      await sut.write('occupant-1/child.txt', new Uint8Array([1, 2, 3]));

      let code: string | undefined;
      let path: string | undefined;
      try {
        await sut.writeExclusive('occupant-1', new Uint8Array([9]));
      } catch (err) {
        const data = (err as { data?: { code?: string; path?: string } }).data;
        code = data?.code;
        path = data?.path;
      }

      const entries = await sut.readdir('occupant-1');
      const childBytes = await sut.read('occupant-1/child.txt');

      return {
        code,
        path,
        childNames: entries.map((entry) => entry.name),
        childBytes: Array.from(childBytes),
      };
    });

    await test.step('writeExclusive reports FILE_EXISTS on the directory path', () => {
      expect(result.code).toBe('FILE_EXISTS');
      expect(result.path).toBe('occupant-1');
    });

    await test.step('the directory and its child are still there afterwards', () => {
      expect(result.childNames).toContain('child.txt');
      expect(result.childBytes).toEqual([1, 2, 3]);
    });
  });

  test('Given a directory occupying the target path, When write, Then it throws PERMISSION_DENIED against real OPFS', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());

      await sut.mkdir('occupant-2');
      await sut.write('occupant-2/child.txt', new Uint8Array([4, 5, 6]));

      let code: string | undefined;
      let path: string | undefined;
      try {
        await sut.write('occupant-2', new Uint8Array([9]));
      } catch (err) {
        const data = (err as { data?: { code?: string; path?: string } }).data;
        code = data?.code;
        path = data?.path;
      }

      const entries = await sut.readdir('occupant-2');
      const childBytes = await sut.read('occupant-2/child.txt');
      const dirStat = await sut.stat('occupant-2');
      const dirExists = await sut.exists('occupant-2');

      // The ancestor-fault mapping is distinct from the leaf one: a regular file
      // blocking an ancestor segment reports NOT_A_DIRECTORY, not PERMISSION_DENIED.
      await sut.write('ancestor-file.txt', new Uint8Array([7]));
      let ancestorCode: string | undefined;
      try {
        await sut.write('ancestor-file.txt/nested.txt', new Uint8Array([8]));
      } catch (err) {
        const data = (err as { data?: { code?: string } }).data;
        ancestorCode = data?.code;
      }

      return {
        code,
        path,
        childNames: entries.map((entry) => entry.name),
        childBytes: Array.from(childBytes),
        isDirectory: dirStat.isDirectory,
        dirExists,
        ancestorCode,
      };
    });

    await test.step('write on a directory reports PERMISSION_DENIED', () => {
      expect(result.code).toBe('PERMISSION_DENIED');
      expect(result.path).toBe('occupant-2');
    });

    await test.step('the directory and its child are unchanged', () => {
      expect(result.childNames).toContain('child.txt');
      expect(result.childBytes).toEqual([4, 5, 6]);
    });

    await test.step('stat and exists still resolve the create:false mapping on a directory', () => {
      expect(result.isDirectory).toBe(true);
      expect(result.dirExists).toBe(true);
    });

    await test.step('a regular file blocking an ancestor segment reports NOT_A_DIRECTORY', () => {
      expect(result.ancestorCode).toBe('NOT_A_DIRECTORY');
    });
  });

  test('Given a file source and a directory destination, When rename, Then it throws PERMISSION_DENIED and the source survives', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());

      await sut.write('src.txt', new Uint8Array([1, 2, 3]));
      await sut.mkdir('dst-dir');
      await sut.write('dst-dir/child.txt', new Uint8Array([4, 5, 6]));

      let code: string | undefined;
      let path: string | undefined;
      try {
        await sut.rename('src.txt', 'dst-dir');
      } catch (err) {
        const data = (err as { data?: { code?: string; path?: string } }).data;
        code = data?.code;
        path = data?.path;
      }

      const srcBytes = await sut.read('src.txt');
      const entries = await sut.readdir('dst-dir');
      const childBytes = await sut.read('dst-dir/child.txt');

      return {
        code,
        path,
        srcBytes: Array.from(srcBytes),
        dstNames: entries.map((entry) => entry.name),
        dstChildBytes: Array.from(childBytes),
      };
    });

    await test.step('rename onto a directory destination reports PERMISSION_DENIED', () => {
      expect(result.code).toBe('PERMISSION_DENIED');
      expect(result.path).toBe('dst-dir');
    });

    await test.step('the source file survives — nothing was moved', () => {
      expect(result.srcBytes).toEqual([1, 2, 3]);
    });

    await test.step('the destination directory is unchanged', () => {
      expect(result.dstNames).toContain('child.txt');
      expect(result.dstChildBytes).toEqual([4, 5, 6]);
    });
  });
  test('Given a regular file, When rename onto itself, Then it is a no-op and the file survives', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
      await sut.write('same.txt', new Uint8Array([7, 8, 9]));

      await sut.rename('same.txt', 'same.txt');
      // The same entry spelled two ways: the move onto itself keeps the file.
      await sut.rename('/same.txt', 'same.txt');
      const survivor = await sut.exists('same.txt');
      const bytes = survivor ? Array.from(await sut.read('same.txt')) : [];

      let absentCode: string | undefined;
      try {
        await sut.rename('missing.txt', 'missing.txt');
      } catch (err) {
        absentCode = (err as { data?: { code?: string } }).data?.code;
      }

      return { survivor, bytes, absentCode };
    });

    await test.step('the file is still there with its bytes — the move onto itself kept it', () => {
      expect(result.survivor).toBe(true);
      expect(result.bytes).toEqual([7, 8, 9]);
    });

    await test.step('an absent source is still refused with FILE_NOT_FOUND', () => {
      expect(result.absentCode).toBe('FILE_NOT_FOUND');
    });
  });
});

test.describe('OPFS listing refusals', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given a regular file, When readdir lists it, Then it throws NOT_A_DIRECTORY against real OPFS', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
      await sut.write('listed-file.txt', new Uint8Array([1, 2]));

      const refusalOf = async (path: string) => {
        try {
          await sut.readdir(path);
          return undefined;
        } catch (err) {
          return (err as { data?: { code?: string; path?: string } }).data;
        }
      };
      const fileRefusal = await refusalOf('listed-file.txt');
      const missingRefusal = await refusalOf('never-created-dir');
      const fileBytes = Array.from(await sut.read('listed-file.txt'));

      return {
        fileCode: fileRefusal?.code,
        filePath: fileRefusal?.path,
        missingCode: missingRefusal?.code,
        fileBytes,
      };
    });

    await test.step('readdir on a regular file reports NOT_A_DIRECTORY on the file path', () => {
      expect(result.fileCode).toBe('NOT_A_DIRECTORY');
      expect(result.filePath).toBe('listed-file.txt');
    });

    await test.step('readdir on a missing entry still reports FILE_NOT_FOUND', () => {
      expect(result.missingCode).toBe('FILE_NOT_FOUND');
    });

    await test.step('the listed file is unchanged', () => {
      expect(result.fileBytes).toEqual([1, 2]);
    });
  });
});

test.describe('OPFS presence probe', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given a file, a directory and a missing entry, When lexists probes each, Then it reports the file and the directory present against real OPFS', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
      await sut.write('probed/file.txt', new Uint8Array([1]));
      await sut.mkdir('probed/dir');

      return {
        file: await sut.lexists('probed/file.txt'),
        directory: await sut.lexists('probed/dir'),
        missing: await sut.lexists('probed/missing.txt'),
        beneathMissing: await sut.lexists('never-created/file.txt'),
      };
    });

    await test.step('a file and a directory are present', () => {
      expect(result.file).toBe(true);
      expect(result.directory).toBe(true);
    });

    await test.step('a missing entry and an entry beneath a missing directory are absent', () => {
      expect(result.missing).toBe(false);
      expect(result.beneathMissing).toBe(false);
    });
  });
});

test.describe('OPFS refusals beneath a regular file', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given a regular file standing where a directory is needed, When each surface addresses a path beneath it, Then it throws NOT_A_DIRECTORY against real OPFS', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(async () => {
      const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
      const mod = (await import(MODULE_PATH)) as {
        BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
      };
      const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
      await sut.write('blocking-file.txt', new Uint8Array([3]));
      const beneath = 'blocking-file.txt/x';

      const codeOf = async (call: () => Promise<unknown>) => {
        try {
          await call();
          return 'resolved';
        } catch (err) {
          return (err as { data?: { code?: string } }).data?.code;
        }
      };
      const codes = {
        read: await codeOf(() => sut.read(beneath)),
        writeExclusive: await codeOf(() => sut.writeExclusive(beneath, new Uint8Array([4]))),
        stat: await codeOf(() => sut.stat(beneath)),
        exists: await codeOf(() => sut.exists(beneath)),
        lexists: await codeOf(() => sut.lexists(beneath)),
        readdir: await codeOf(() => sut.readdir(beneath)),
        mkdir: await codeOf(() => sut.mkdir(beneath)),
        rm: await codeOf(() => sut.rm(beneath)),
        rmRecursive: await codeOf(() => sut.rmRecursive(beneath)),
      };
      const mkdirOnFileCode = await codeOf(() => sut.mkdir('blocking-file.txt'));
      const fileBytes = Array.from(await sut.read('blocking-file.txt'));

      return { codes, mkdirOnFileCode, fileBytes };
    });

    await test.step('every surface reports NOT_A_DIRECTORY', () => {
      expect(result.codes).toEqual({
        read: 'NOT_A_DIRECTORY',
        writeExclusive: 'NOT_A_DIRECTORY',
        stat: 'NOT_A_DIRECTORY',
        exists: 'NOT_A_DIRECTORY',
        lexists: 'NOT_A_DIRECTORY',
        readdir: 'NOT_A_DIRECTORY',
        mkdir: 'NOT_A_DIRECTORY',
        rm: 'NOT_A_DIRECTORY',
        rmRecursive: 'NOT_A_DIRECTORY',
      });
    });

    await test.step('mkdir of the file path itself reports FILE_EXISTS', () => {
      expect(result.mkdirOnFileCode).toBe('FILE_EXISTS');
    });

    await test.step('the blocking file is unchanged', () => {
      expect(result.fileBytes).toEqual([3]);
    });
  });
});

// Local typing aid for the surface the probe drives — not a shared contract;
// the real facade lives in src/repository.ts.
interface DeltaChainProbeRepo {
  init(): Promise<unknown>;
  dispose(): Promise<void>;
  primitives: {
    readBlob(id: string): Promise<{ content: Uint8Array }>;
  };
}

interface DeltaChainProbeOpener {
  openRepository(opts: { rootHandle: FileSystemDirectoryHandle }): Promise<DeltaChainProbeRepo>;
}

interface DeltaChainFixture {
  readonly packBytes: ReadonlyArray<number>;
  readonly idxBytes: ReadonlyArray<number>;
  readonly tipId: string;
}

interface DeltaChainProbeResult {
  readonly getFileCalls: number;
  readonly getDirectoryHandleCalls: number;
  readonly wallTimeMs: number;
  readonly contentLength: number;
}

const DELTA_CHAIN_DEPTH = 10;
const DELTA_CHAIN_PACK_NAME = 'pack-depth-10-probe';

// A pack of one base blob plus DELTA_CHAIN_DEPTH ofs-deltas, each chained off
// the previous entry — a linear depth-10 chain, built byte-exact with the
// synthetic pack fixture rather than through real git or the deltify
// heuristic, so the depth is guaranteed rather than merely likely.
async function buildDeltaChainFixture(): Promise<DeltaChainFixture> {
  const ctx = await buildSeededContext();
  const entries: EntrySpec[] = [
    { kind: 'base', type: 'blob', content: new TextEncoder().encode('depth-10 probe base\n') },
  ];
  for (let depth = 1; depth <= DELTA_CHAIN_DEPTH; depth += 1) {
    entries.push({
      kind: 'ofs-delta',
      baseIndex: depth - 1,
      targetContent: new TextEncoder().encode(`depth-10 probe layer ${depth}\n`.repeat(depth)),
    });
  }
  const build = await buildSyntheticPack(ctx, entries);
  const tipId = build.ids[build.ids.length - 1];
  if (tipId === undefined) throw new Error('synthetic delta chain produced no tip id');
  return { packBytes: Array.from(build.packBytes), idxBytes: Array.from(build.idxBytes), tipId };
}

test.describe('OPFS depth-10 delta-chain read — cold-read directory-walk probe', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given a depth-10 delta chain packed into OPFS, When the tip blob is read, Then getFile()/getDirectoryHandle() counts and wall time are reported', async ({
    readyPage,
  }) => {
    const fixture = await buildDeltaChainFixture();

    const result: DeltaChainProbeResult = await readyPage.evaluate(
      async ({ packBytes, idxBytes, tipId, packName }) => {
        const tsgit = (window as unknown as { __tsgit: DeltaChainProbeOpener }).__tsgit;
        const rootHandle = await navigator.storage.getDirectory();
        const repo = await tsgit.openRepository({ rootHandle });
        try {
          await repo.init();

          // Writes the two pack files directly through the native OPFS
          // handle API (never through tsgit's own FileSystem adapter), so
          // the setup writes never pollute the counters installed below.
          const gitDir = await rootHandle.getDirectoryHandle('.git');
          const objectsDir = await gitDir.getDirectoryHandle('objects');
          const packDir = await objectsDir.getDirectoryHandle('pack', { create: true });
          const packFile = await packDir.getFileHandle(`${packName}.pack`, { create: true });
          const packWritable = await packFile.createWritable();
          await packWritable.write(new Uint8Array(packBytes));
          await packWritable.close();
          const idxFile = await packDir.getFileHandle(`${packName}.idx`, { create: true });
          const idxWritable = await idxFile.createWritable();
          await idxWritable.write(new Uint8Array(idxBytes));
          await idxWritable.close();

          let getFileCalls = 0;
          let getDirectoryHandleCalls = 0;
          const originalGetFile = FileSystemFileHandle.prototype.getFile;
          FileSystemFileHandle.prototype.getFile = function (
            this: FileSystemFileHandle,
          ): Promise<File> {
            getFileCalls += 1;
            return originalGetFile.call(this);
          };
          const originalGetDirectoryHandle = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
          FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (
            this: FileSystemDirectoryHandle,
            name: string,
            options?: FileSystemGetDirectoryOptions,
          ): Promise<FileSystemDirectoryHandle> {
            getDirectoryHandleCalls += 1;
            return originalGetDirectoryHandle.call(this, name, options);
          };

          const start = performance.now();
          const blob = await repo.primitives.readBlob(tipId);
          const wallTimeMs = performance.now() - start;

          FileSystemFileHandle.prototype.getFile = originalGetFile;
          FileSystemDirectoryHandle.prototype.getDirectoryHandle = originalGetDirectoryHandle;

          return {
            getFileCalls,
            getDirectoryHandleCalls,
            wallTimeMs,
            contentLength: blob.content.length,
          };
        } finally {
          await repo.dispose();
        }
      },
      {
        packBytes: fixture.packBytes,
        idxBytes: fixture.idxBytes,
        tipId: fixture.tipId,
        packName: DELTA_CHAIN_PACK_NAME,
      },
    );

    await test.step('reports getFile()/getDirectoryHandle() call counts and wall time', () => {
      console.log(`[probe:depth-10-delta-chain] ${JSON.stringify(result)}`);
      expect(result.getFileCalls).toBeGreaterThan(0);
      expect(result.getDirectoryHandleCalls).toBeGreaterThan(0);
    });

    await test.step('reads the correct tip content through the chain', () => {
      expect(result.contentLength).toBeGreaterThan(0);
    });
  });
});

const EXCLUSIVE_ROUNDS = 10;
const EXCLUSIVE_BYTES = 65_536;
const ONE_WINNER = { outcomes: ['FILE_EXISTS', 'ok'], refusedLengths: [EXCLUSIVE_BYTES] };
const ONE_WINNER_EACH_ROUND = Array.from({ length: EXCLUSIVE_ROUNDS }, () => ONE_WINNER);

interface Claim {
  readonly outcome: string;
  readonly length?: number;
}

type ClaimPath = (fs: OpfsFs, path: string, size: number) => Promise<Claim>;

interface ClaimingWindow {
  claimPath: ClaimPath;
}

// A refused call reads the file at once, so a row also tells what the loser finds.
const installClaimPath = (page: Page): Promise<void> =>
  page.evaluate(() => {
    (window as unknown as ClaimingWindow).claimPath = async (fs, path, size) => {
      try {
        await fs.writeExclusive(path, new Uint8Array(size).fill(1));
        return { outcome: 'ok' };
      } catch (err) {
        const { data, name } = err as { data?: { code?: string }; name: string };
        return { outcome: data?.code ?? name, length: (await fs.read(path)).length };
      }
    };
  });

const toRound = (claims: ReadonlyArray<Claim>) => ({
  outcomes: claims.map((claim) => claim.outcome).sort(),
  refusedLengths: claims.filter((claim) => claim.outcome !== 'ok').map((claim) => claim.length),
});

interface ExclusiveAddRepo {
  init(): Promise<unknown>;
  add(paths: ReadonlyArray<string>): Promise<unknown>;
  status(): Promise<{ changes: ReadonlyArray<{ path: string }> }>;
  dispose(): Promise<void>;
}

interface ExclusiveAddOpener {
  openRepository(opts: { rootHandle: FileSystemDirectoryHandle }): Promise<ExclusiveAddRepo>;
}

test.describe('OPFS exclusive create', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given one adapter, When writeExclusive runs twice at once on one path, Then one call wins and the other finds the whole file', async ({
    readyPage,
  }) => {
    await installClaimPath(readyPage);

    const result = await readyPage.evaluate(
      async ({ rounds, size }) => {
        const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
        const mod = (await import(MODULE_PATH)) as {
          BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
        };
        const { claimPath } = window as unknown as ClaimingWindow;
        const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
        const claims: Claim[][] = [];
        for (let round = 0; round < rounds; round += 1) {
          const path = `one/f${round}`;
          claims.push(await Promise.all([claimPath(sut, path, size), claimPath(sut, path, size)]));
        }
        return claims;
      },
      { rounds: EXCLUSIVE_ROUNDS, size: EXCLUSIVE_BYTES },
    );

    expect(result.map(toRound)).toEqual(ONE_WINNER_EACH_ROUND);
  });

  test('Given two adapters over nested roots, When each creates the same file at once, Then one call wins and the other finds the whole file', async ({
    readyPage,
  }) => {
    await installClaimPath(readyPage);

    const result = await readyPage.evaluate(
      async ({ rounds, size }) => {
        const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
        const mod = (await import(MODULE_PATH)) as {
          BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
        };
        const { claimPath } = window as unknown as ClaimingWindow;
        const root = await navigator.storage.getDirectory();
        const nested = await root.getDirectoryHandle('sub', { create: true });
        const outer = new mod.BrowserFileSystem(root);
        const inner = new mod.BrowserFileSystem(nested);
        const claims: Claim[][] = [];
        for (let round = 0; round < rounds; round += 1) {
          claims.push(
            await Promise.all([
              claimPath(outer, `sub/f${round}`, size),
              claimPath(inner, `f${round}`, size),
            ]),
          );
        }
        return claims;
      },
      { rounds: EXCLUSIVE_ROUNDS, size: EXCLUSIVE_BYTES },
    );

    expect(result.map(toRound)).toEqual(ONE_WINNER_EACH_ROUND);
  });

  test('Given two pages of one origin, When each creates the same file at once, Then one call wins and the other finds the whole file', async ({
    readyPage,
    context,
  }) => {
    const otherPage = await context.newPage();
    await waitForTsgitReady(otherPage);
    const pages = [readyPage, otherPage];
    await Promise.all(pages.map(installClaimPath));
    const claimFrom = (page: Page, path: string): Promise<Claim> =>
      page.evaluate(
        async ({ path, size }) => {
          const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
          const mod = (await import(MODULE_PATH)) as {
            BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
          };
          const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
          return (window as unknown as ClaimingWindow).claimPath(sut, path, size);
        },
        { path, size: EXCLUSIVE_BYTES },
      );

    const result: Claim[][] = [];
    for (let round = 0; round < EXCLUSIVE_ROUNDS; round += 1) {
      result.push(await Promise.all(pages.map((page) => claimFrom(page, `pages/f${round}`))));
    }

    expect(result.map(toRound)).toEqual(ONE_WINNER_EACH_ROUND);
  });

  test('Given a page and a worker, When each creates the same file at once, Then one call wins and the other finds the whole file', async ({
    readyPage,
  }) => {
    await installClaimPath(readyPage);

    const result = await readyPage.evaluate(
      async ({ rounds, size }) => {
        const modulePath = `${location.origin}/dist/esm/adapters/browser/index.js`;
        const mod = (await import(modulePath)) as {
          BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
        };
        const source = `
          import { BrowserFileSystem } from '${modulePath}';
          const fs = new BrowserFileSystem(await navigator.storage.getDirectory());
          self.onmessage = async ({ data: path }) => {
            try {
              await fs.writeExclusive(path, new Uint8Array(${size}).fill(1));
              self.postMessage({ outcome: 'ok' });
            } catch (err) {
              const outcome = err.data?.code ?? err.name;
              self.postMessage({ outcome, length: (await fs.read(path)).length });
            }
          };
          self.postMessage('ready');
        `;
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const worker = new Worker(url, { type: 'module' });
        const nextMessage = (): Promise<unknown> =>
          new Promise((resolve, reject) => {
            worker.onmessage = (event) => resolve(event.data);
            worker.onerror = (event) => reject(new Error(event.message));
          });
        await nextMessage();
        const { claimPath } = window as unknown as ClaimingWindow;
        const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
        const claims: Claim[][] = [];
        for (let round = 0; round < rounds; round += 1) {
          const path = `worker/f${round}`;
          const fromWorker = nextMessage() as Promise<Claim>;
          worker.postMessage(path);
          claims.push(await Promise.all([claimPath(sut, path, size), fromWorker]));
        }
        worker.terminate();
        URL.revokeObjectURL(url);
        return claims;
      },
      { rounds: EXCLUSIVE_ROUNDS, size: EXCLUSIVE_BYTES },
    );

    expect(result.map(toRound)).toEqual(ONE_WINNER_EACH_ROUND);
  });

  test('Given one repository, When two adds run at once, Then each add stages its file or is refused on the lock', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(
      async ({ rounds, size }) => {
        const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
        const mod = (await import(MODULE_PATH)) as {
          BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
        };
        const tsgit = (window as unknown as { __tsgit: ExclusiveAddOpener }).__tsgit;
        const root = await navigator.storage.getDirectory();
        const names = ['f1', 'f2'];
        const verdicts: string[][] = [];
        for (let round = 0; round < rounds; round += 1) {
          const rootHandle = await root.getDirectoryHandle(`r${round}`, { create: true });
          const repo = await tsgit.openRepository({ rootHandle });
          try {
            await repo.init();
            const sut = new mod.BrowserFileSystem(rootHandle);
            for (const [index, name] of names.entries()) {
              await sut.write(name, new Uint8Array(size).fill(index + 1));
            }
            const outcomes = await Promise.all(
              names.map((name) =>
                repo.add([name]).then(
                  () => 'ok',
                  (err: { data?: { code?: string }; name: string }) => err.data?.code ?? err.name,
                ),
              ),
            );
            const staged = (await repo.status()).changes.map((change) => change.path);
            verdicts.push(
              names.map(
                (name, index) =>
                  `${outcomes[index]}:${staged.includes(name) ? 'staged' : 'unstaged'}`,
              ),
            );
          } finally {
            await repo.dispose();
          }
        }
        return verdicts;
      },
      { rounds: EXCLUSIVE_ROUNDS, size: EXCLUSIVE_BYTES },
    );

    const allowed = ['ok:staged', 'RESOURCE_LOCKED:unstaged'];
    expect(result.flat().filter((verdict) => !allowed.includes(verdict))).toEqual([]);
    expect(result.filter((round) => !round.includes('ok:staged'))).toEqual([]);
  });
});

const REPLACE_ROUNDS = 100;
// The bytes of each version in turn, the version at `index` filled with `index + 1`. The sizes differ
// so that the bytes of one version read at the length of another show.
const REPLACED_SIZES = [100, 300_000, 5_000, 70_000];
const READ_BOUND = 20_000;
const WRITER_DONE_KEY = 'opfs-replace-writer-done';

interface ReadingWindow {
  hasReadWhole?: boolean;
}

const REPLACEMENTS = [
  { title: 'renaming over', writtenPath: 'rr/t.lock' },
  { title: 'writing', writtenPath: 'rr/t' },
];

test.describe('OPFS read beside a replacement', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  for (const { title, writtenPath } of REPLACEMENTS) {
    test(`Given one page ${title} a file, When another page reads it, Then every read returns one whole version`, async ({
      readyPage,
      context,
    }) => {
      const otherPage = await context.newPage();
      await waitForTsgitReady(otherPage);
      await readyPage.evaluate(
        async ({ sizes, doneKey }) => {
          const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
          const mod = (await import(MODULE_PATH)) as {
            BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
          };
          const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
          localStorage.removeItem(doneKey);
          await sut.write('rr/t', new Uint8Array(sizes[0] as number).fill(1));
        },
        { sizes: REPLACED_SIZES, doneKey: WRITER_DONE_KEY },
      );

      const reading = otherPage.evaluate(
        async ({ sizes, doneKey, bound }) => {
          const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
          const mod = (await import(MODULE_PATH)) as {
            BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
          };
          const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
          const rejections: string[] = [];
          const wholeVersions: number[] = [];
          let torn = 0;
          for (let i = 0; i < bound && localStorage.getItem(doneKey) === null; i += 1) {
            try {
              const bytes = await sut.read('rr/t');
              const fill = bytes[0] ?? 0;
              if (bytes.length === sizes[fill - 1] && bytes.every((byte) => byte === fill)) {
                if (!wholeVersions.includes(fill)) wholeVersions.push(fill);
                (window as unknown as ReadingWindow).hasReadWhole = true;
              } else torn += 1;
            } catch (err) {
              rejections.push((err as Error).name);
            }
          }
          return { rejections, torn, wholeVersions };
        },
        { sizes: REPLACED_SIZES, doneKey: WRITER_DONE_KEY, bound: READ_BOUND },
      );
      // The replacements start only once the reader reads, however long its page took to start.
      await otherPage.waitForFunction(
        () => (window as unknown as ReadingWindow).hasReadWhole === true,
      );
      const writing = readyPage.evaluate(
        async ({ rounds, sizes, doneKey, writtenPath }) => {
          const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
          const mod = (await import(MODULE_PATH)) as {
            BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
          };
          const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
          try {
            for (let round = 0; round < rounds; round += 1) {
              const index = round % sizes.length;
              const version = new Uint8Array(sizes[index] as number).fill(index + 1);
              await sut.write(writtenPath, version);
              if (writtenPath !== 'rr/t') await sut.rename(writtenPath, 'rr/t');
            }
          } finally {
            localStorage.setItem(doneKey, 'done');
          }
        },
        { rounds: REPLACE_ROUNDS, sizes: REPLACED_SIZES, doneKey: WRITER_DONE_KEY, writtenPath },
      );
      const [result] = await Promise.all([reading, writing]);

      expect(result.rejections).toEqual([]);
      expect(result.torn).toBe(0);
      const replacements = result.wholeVersions.filter((version) => version !== 1);
      expect(replacements).not.toEqual([]);
    });
  }
});

// Long enough for a second write of the same bytes to carry a later date.
const LATER_DATE_DELAY_MS = 50;
const RENAME_CASES = [
  { src: 'mv/a', dst: 'mv/b', isOccupied: true },
  { src: 'mv/a', dst: 'other/b', isOccupied: true },
  { src: 'mv/a', dst: 'missing/dir/b', isOccupied: false },
];

test.describe('OPFS rename', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given a file, When renamed over another one or into a directory that does not exist, Then the target takes its bytes and date', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(
      async ({ cases, delayMs }) => {
        const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
        const mod = (await import(MODULE_PATH)) as {
          BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
        };
        const sut = new mod.BrowserFileSystem(await navigator.storage.getDirectory());
        const moves: {
          bytes: number[];
          sourceLeft: boolean;
          written: number;
          moved: number;
        }[] = [];
        for (const { src, dst, isOccupied } of cases) {
          if (isOccupied) await sut.write(dst, new Uint8Array([9]));
          await sut.write(src, new Uint8Array([1, 2, 3]));
          const written = (await sut.stat(src)).mtimeMs;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          await sut.rename(src, dst);
          moves.push({
            bytes: Array.from(await sut.read(dst)),
            sourceLeft: await sut.exists(src),
            written,
            moved: (await sut.stat(dst)).mtimeMs,
          });
        }
        return moves;
      },
      { cases: RENAME_CASES, delayMs: LATER_DATE_DELAY_MS },
    );

    await test.step('the target has the new bytes and the source does not exist', () => {
      expect(result.map(({ bytes, sourceLeft }) => ({ bytes, sourceLeft }))).toEqual(
        RENAME_CASES.map(() => ({ bytes: [1, 2, 3], sourceLeft: false })),
      );
    });

    await test.step('the target keeps the date of the source', () => {
      expect(result.map(({ moved }) => moved)).toEqual(result.map(({ written }) => written));
    });
  });
});

const REFTABLE_ROUNDS = 10;
const TAGS_PER_ROUND = 10;
const ALLOWED_TAG_VERDICTS = ['ok:written', 'REFTABLE_LOCKED:absent'];

// The shape `git init --ref-format=reftable` leaves, with an empty stack.
const REFTABLE_REPOSITORY_FILES = [
  ['.git/config', '[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable\n'],
  ['.git/HEAD', 'ref: refs/heads/main\n'],
  ['.git/objects/info/packs', ''],
  ['.git/refs/heads', 'this repository uses the reftable format\n'],
  ['.git/reftable/tables.list', ''],
] as const;

interface TaggingRepository {
  primitives: { writeObject(object: unknown): Promise<string> };
  tag: {
    create(input: { name: string; target: string }): Promise<unknown>;
    list(): Promise<{ tags: ReadonlyArray<{ name: string }> }>;
  };
  dispose(): Promise<void>;
}

interface TaggingOpener {
  openRepository(options: { rootHandle: FileSystemDirectoryHandle }): Promise<TaggingRepository>;
}

test.describe('OPFS reftable', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');

  test('Given two repository objects on one reftable repository, When they create tags at once, Then each tag is written or refused on the lock', async ({
    readyPage,
  }) => {
    const result = await readyPage.evaluate(
      async ({ rounds, tags, files }) => {
        const MODULE_PATH = '/dist/esm/adapters/browser/index.js';
        const mod = (await import(MODULE_PATH)) as {
          BrowserFileSystem: new (rootHandle: FileSystemDirectoryHandle) => OpfsFs;
        };
        const tsgit = (window as unknown as { __tsgit: TaggingOpener }).__tsgit;
        const root = await navigator.storage.getDirectory();
        const author = {
          name: 'A U Thor',
          email: 'author@example.com',
          timestamp: 0,
          timezoneOffset: '+0000',
        };
        const outcomes: { verdicts: string[]; locks: string[] }[] = [];
        for (let round = 0; round < rounds; round += 1) {
          const rootHandle = await root.getDirectoryHandle(`rt${round}`, { create: true });
          const sut = new mod.BrowserFileSystem(rootHandle);
          for (const [path, content] of files) {
            await sut.write(path, new TextEncoder().encode(content));
          }
          const writers = [
            await tsgit.openRepository({ rootHandle }),
            await tsgit.openRepository({ rootHandle }),
          ] as const;
          const target = await writers[0].primitives.writeObject({
            type: 'commit',
            id: '',
            data: {
              tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
              parents: [],
              author,
              committer: author,
              message: 'tagged commit',
              extraHeaders: [],
            },
          });
          const names = Array.from({ length: tags }, (_, index) => `t${index}`);
          const codes = await Promise.all(
            names.map((name, index) =>
              writers[index % 2 === 0 ? 0 : 1].tag.create({ name, target }).then(
                () => 'ok',
                (err: { data?: { code?: string }; name: string }) => err.data?.code ?? err.name,
              ),
            ),
          );
          const reader = await tsgit.openRepository({ rootHandle });
          const listed = (await reader.tag.list()).tags.map((tag) => tag.name);
          outcomes.push({
            verdicts: names.map(
              (name, index) =>
                `${codes[index]}:${listed.includes(`refs/tags/${name}`) ? 'written' : 'absent'}`,
            ),
            locks: (await sut.readdir('.git/reftable'))
              .map((entry) => entry.name)
              .filter((name) => name.endsWith('.lock')),
          });
          await Promise.all([...writers, reader].map((repo) => repo.dispose()));
        }
        return outcomes;
      },
      { rounds: REFTABLE_ROUNDS, tags: TAGS_PER_ROUND, files: REFTABLE_REPOSITORY_FILES },
    );

    await test.step('each tag is written, or refused on the lock and absent', () => {
      const verdicts = result.flatMap((round) => round.verdicts);
      expect(verdicts.filter((verdict) => !ALLOWED_TAG_VERDICTS.includes(verdict))).toEqual([]);
    });

    await test.step('each round writes at least one tag', () => {
      expect(result.filter((round) => !round.verdicts.includes('ok:written'))).toEqual([]);
    });

    await test.step('no lock is left behind', () => {
      expect(result.flatMap((round) => round.locks)).toEqual([]);
    });
  });
});
