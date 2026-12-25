import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorDataCode } from '../../../src/domain/error-data-code.js';
import { TsgitError } from '../../../src/domain/index.js';
import { encode } from '../../../src/domain/objects/encoding.js';
import type { FileStat, FileSystem } from '../../../src/ports/file-system.js';

export interface FileSystemContractEnv {
  readonly fs: FileSystem;
  readonly rootDir: string;
  readonly getRootDirSibling: () => Promise<string>;
  readonly getExistingInRoot: () => Promise<string>;
  readonly cleanup?: () => Promise<void>;
  /**
   * Optional per-adapter declaration for the in-root-symlink-escaping-read
   * row: `create` plants a symlink whose target lies outside every
   * containment root and returns the in-root path to read THROUGH (the
   * link itself, not its target). `expected` is the adapter's own
   * containment posture for a read that follows it — Node declares
   * `'allowed'` (git parity: reads follow symlinks, even escaping ones);
   * Memory declares `'refused'` (its containment is structural — every
   * lookup, including a symlink target reached mid-follow, is re-resolved
   * against its own root). Omit entirely to skip the row (e.g. an adapter
   * whose `symlink` is unsupported).
   */
  readonly symlinkReadEscape?: {
    readonly create: () => Promise<string>;
    readonly expected: 'allowed' | 'refused';
  };
  /**
   * Declares that a refusal raised while resolving a path segment — a symbolic link loop, or a
   * regular file or dangling symbolic link standing where a directory is needed — carries a code
   * this adapter pins on the current host. The rows asserting those codes run only when it is
   * declared. Memory declares it everywhere: its codes are structural. Node declares it on POSIX
   * hosts, where each code maps an explicit errno (`ELOOP`, `ENOTDIR`, `ENOENT`); Windows
   * resolves such segments through reparse points and reports a file used as a directory as
   * `ENOENT` or `EINVAL`, so the rows are skipped there rather than asserting unpinned codes.
   */
  readonly segmentRefusals?: 'pinned';
  /**
   * Plants a regular file at `path` whose modification time lies far in the past, so a
   * `utimeNow` row can observe the stamp advancing. Required by the rows that assert it.
   */
  readonly createBackdatedFile?: (path: string) => Promise<void>;
  /**
   * Declares an adapter configured to refuse blocking calls (the threadpool opt-out): its
   * synchronous presence probe is not offered, so the caller takes the async probe.
   */
  readonly syncProbe?: 'declined';
}

/** What the synchronous presence probe must answer where an answering adapter answers `answered`. */
const syncProbeAnswer = <T>(env: FileSystemContractEnv, answered: T): T | undefined =>
  env.syncProbe === 'declined' ? undefined : answered;

const SEGMENT_REFUSALS_UNPINNED =
  'segment refusal codes are not pinned for this adapter on this host';

interface PathCall {
  readonly name: string;
  readonly invoke: (env: FileSystemContractEnv, path: string) => Promise<unknown>;
}

const pathCalls: ReadonlyArray<PathCall> = [
  { name: 'read', invoke: (e, p) => e.fs.read(p) },
  { name: 'readSlice', invoke: (e, p) => e.fs.readSlice(p, 0, 1) },
  { name: 'readUtf8', invoke: (e, p) => e.fs.readUtf8(p) },
  { name: 'write', invoke: (e, p) => e.fs.write(p, new Uint8Array()) },
  { name: 'writeExclusive', invoke: (e, p) => e.fs.writeExclusive(p, new Uint8Array()) },
  {
    name: 'writeStream',
    invoke: (e, p) =>
      e.fs.writeStream(
        p,
        (async function* () {
          yield new Uint8Array();
        })(),
      ),
  },
  { name: 'writeUtf8', invoke: (e, p) => e.fs.writeUtf8(p, '') },
  { name: 'append', invoke: (e, p) => e.fs.append(p, encode('')) },
  { name: 'exists', invoke: (e, p) => e.fs.exists(p) },
  { name: 'stat', invoke: (e, p) => e.fs.stat(p) },
  { name: 'lstat', invoke: (e, p) => e.fs.lstat(p) },
  { name: 'lexists', invoke: (e, p) => lexists(e.fs, p) },
  { name: 'readdir', invoke: (e, p) => e.fs.readdir(p) },
  { name: 'mkdir', invoke: (e, p) => e.fs.mkdir(p) },
  { name: 'rm', invoke: (e, p) => e.fs.rm(p) },
  {
    name: 'rename-src',
    invoke: async (e, p) => {
      const validDst = await e.getExistingInRoot();
      return e.fs.rename(p, `${validDst}-renamed`);
    },
  },
  {
    name: 'rename-dst',
    invoke: async (e, p) => {
      const validSrc = await e.getExistingInRoot();
      return e.fs.rename(validSrc, p);
    },
  },
  { name: 'readlink', invoke: (e, p) => e.fs.readlink(p) },
  { name: 'symlink', invoke: (e, p) => e.fs.symlink('target', p) },
  { name: 'chmod', invoke: (e, p) => e.fs.chmod(p, 0o644) },
  { name: 'utimeNow', invoke: (e, p) => utimeNow(e.fs, p) },
  { name: 'rmRecursive', invoke: (e, p) => e.fs.rmRecursive(p) },
];

interface EnvCall {
  readonly name: string;
  readonly invoke: (env: FileSystemContractEnv) => Promise<unknown>;
}

/** Every surface that reaches the mutual symlink loop `refusal-loop-a` / `-b`, as a component
 *  or as a followed leaf, and `exists` on the leaf. */
const mutualLoopCalls: ReadonlyArray<EnvCall> = [
  { name: 'read', invoke: (e) => e.fs.read(`${e.rootDir}/refusal-loop-a`) },
  { name: 'stat', invoke: (e) => e.fs.stat(`${e.rootDir}/refusal-loop-a`) },
  { name: 'readdir', invoke: (e) => e.fs.readdir(`${e.rootDir}/refusal-loop-a`) },
  { name: 'read through it', invoke: (e) => e.fs.read(`${e.rootDir}/refusal-loop-a/x`) },
  { name: 'lstat through it', invoke: (e) => e.fs.lstat(`${e.rootDir}/refusal-loop-a/x`) },
  {
    name: 'write through it',
    invoke: (e) => e.fs.write(`${e.rootDir}/refusal-loop-a/x`, new Uint8Array()),
  },
  { name: 'lexists through it', invoke: (e) => lexists(e.fs, `${e.rootDir}/refusal-loop-a/x`) },
  { name: 'rm through it', invoke: (e) => e.fs.rm(`${e.rootDir}/refusal-loop-a/x`) },
  { name: 'exists', invoke: (e) => e.fs.exists(`${e.rootDir}/refusal-loop-a`) },
];

/** Every read surface that refuses a directory where a file was expected. */
const directoryReadCalls: ReadonlyArray<EnvCall> = [
  { name: 'read', invoke: (e) => e.fs.read(`${e.rootDir}/refusal-dir`) },
  { name: 'readUtf8', invoke: (e) => e.fs.readUtf8(`${e.rootDir}/refusal-dir`) },
  { name: 'readSlice', invoke: (e) => e.fs.readSlice(`${e.rootDir}/refusal-dir`, 0, 1) },
];

/** Every surface that refuses a path beneath a regular file, `exists` included. */
const beneathFileCalls: ReadonlyArray<PathCall> = [
  { name: 'read', invoke: (e, p) => e.fs.read(p) },
  { name: 'stat', invoke: (e, p) => e.fs.stat(p) },
  { name: 'lstat', invoke: (e, p) => e.fs.lstat(p) },
  { name: 'lexists', invoke: (e, p) => lexists(e.fs, p) },
  { name: 'tryLstat', invoke: (e, p) => tryLstat(e.fs, p) },
  { name: 'tryReadUtf8', invoke: (e, p) => tryReadUtf8(e.fs, p) },
  { name: 'readlink', invoke: (e, p) => e.fs.readlink(p) },
  { name: 'rm', invoke: (e, p) => e.fs.rm(p) },
  { name: 'rename', invoke: (e, p) => e.fs.rename(p, `${e.rootDir}/refusal-file-rename-dst`) },
  { name: 'rmRecursive', invoke: (e, p) => e.fs.rmRecursive(p) },
  { name: 'exists', invoke: (e, p) => e.fs.exists(p) },
];

/** The surfaces that look a path up, refusing a regular file named with a trailing slash. */
const trailingSlashFileCalls: ReadonlyArray<PathCall> = [
  { name: 'read', invoke: (e, p) => e.fs.read(p) },
  { name: 'readUtf8', invoke: (e, p) => e.fs.readUtf8(p) },
  { name: 'readSlice', invoke: (e, p) => e.fs.readSlice(p, 0, 1) },
  { name: 'tryReadUtf8', invoke: (e, p) => tryReadUtf8(e.fs, p) },
  { name: 'stat', invoke: (e, p) => e.fs.stat(p) },
  { name: 'lstat', invoke: (e, p) => e.fs.lstat(p) },
  { name: 'tryLstat', invoke: (e, p) => tryLstat(e.fs, p) },
  { name: 'lexists', invoke: (e, p) => lexists(e.fs, p) },
  { name: 'readdir', invoke: (e, p) => e.fs.readdir(p) },
  { name: 'readlink', invoke: (e, p) => e.fs.readlink(p) },
];

/** The create surfaces, which answer a regular file named with a trailing slash as they answer
 *  the file's own path: the entry already exists. */
const trailingSlashCreateCalls: ReadonlyArray<PathCall> = [
  { name: 'writeExclusive', invoke: (e, p) => e.fs.writeExclusive(p, new Uint8Array([2])) },
  { name: 'mkdir', invoke: (e, p) => e.fs.mkdir(p) },
  { name: 'symlink', invoke: (e, p) => e.fs.symlink('refusal-file.bin', p) },
];

/** The intermediate segments that stand where a directory is needed but hold a regular file. */
const fileSegments: ReadonlyArray<{ readonly label: string; readonly segment: string }> = [
  { label: 'a regular file', segment: 'refusal-file.bin' },
  { label: 'a relative symlink to a regular file', segment: 'refusal-file-link' },
];

/** Every surface that reports a path beneath a dangling symbolic link as absent. */
const beneathDanglingReadCalls: ReadonlyArray<PathCall> = [
  { name: 'read', invoke: (e, p) => e.fs.read(p) },
  { name: 'stat', invoke: (e, p) => e.fs.stat(p) },
  { name: 'lstat', invoke: (e, p) => e.fs.lstat(p) },
  { name: 'rm', invoke: (e, p) => e.fs.rm(p) },
];

/** Every surface that creates the entry it addresses, creating missing parents on the way. */
const createCalls: ReadonlyArray<PathCall> = [
  { name: 'write', invoke: (e, p) => e.fs.write(p, new Uint8Array([1])) },
  { name: 'writeExclusive', invoke: (e, p) => e.fs.writeExclusive(p, new Uint8Array([1])) },
  { name: 'writeUtf8', invoke: (e, p) => e.fs.writeUtf8(p, 'content') },
  { name: 'append', invoke: (e, p) => e.fs.append(p, encode('content')) },
  {
    name: 'writeStream',
    invoke: (e, p) =>
      e.fs.writeStream(
        p,
        (async function* () {
          yield new Uint8Array([1]);
        })(),
      ),
  },
  { name: 'mkdir', invoke: (e, p) => e.fs.mkdir(p) },
  { name: 'symlink', invoke: (e, p) => e.fs.symlink('target', p) },
  {
    name: 'rename destination',
    invoke: async (e, p) => e.fs.rename(await e.getExistingInRoot(), p),
  },
];

const DANGLING_COMPONENT = 'sub/dangling-component';
const DANGLING_COMPONENT_TARGET = 'sub/dangling-component-target';

/** Every adapter this suite runs against provides the optional presence probe. */
async function lexists(fs: FileSystem, path: string): Promise<boolean> {
  if (fs.lexists === undefined) throw new Error('the adapter under contract provides no lexists');
  return fs.lexists(path);
}

/** Every adapter this suite runs against provides the optional timestamp refresh. */
async function utimeNow(fs: FileSystem, path: string): Promise<void> {
  if (fs.utimeNow === undefined) throw new Error('the adapter under contract provides no utimeNow');
  return fs.utimeNow(path);
}

/** The adapters this suite runs against provide the optional one-step directory rename. */
async function renameDirectory(fs: FileSystem, src: string, dst: string): Promise<void> {
  if (fs.renameDirectory === undefined) {
    throw new Error('the adapter under contract provides no renameDirectory');
  }
  return fs.renameDirectory(src, dst);
}

/** Every adapter this suite runs against provides the optional non-throwing lstat probe. */
async function tryLstat(fs: FileSystem, path: string): Promise<FileStat | undefined> {
  if (fs.tryLstat === undefined) {
    throw new Error('the adapter under contract provides no tryLstat');
  }
  return fs.tryLstat(path);
}

/** Every adapter this suite runs against provides the optional cause-blind miss probe. */
async function lstatIfReachable(fs: FileSystem, path: string): Promise<FileStat | undefined> {
  if (fs.lstatIfReachable === undefined) {
    throw new Error('the adapter under contract provides no lstatIfReachable');
  }
  return fs.lstatIfReachable(path);
}

/** Settles the root set, then waits out the turn whose sync budget that read spent. */
async function settleSyncProbe(fs: FileSystem, path: string): Promise<void> {
  await fs.exists(path).catch(() => false);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** The optional synchronous presence probe, `undefined` for an adapter that declines to offer it. */
async function lstatReachableSync(fs: FileSystem, path: string): Promise<boolean | undefined> {
  await settleSyncProbe(fs, path);
  return fs.lstatReachableSync?.(path);
}

/** Every adapter this suite runs against provides the optional non-throwing UTF-8 read probe. */
async function tryReadUtf8(fs: FileSystem, path: string): Promise<string | undefined> {
  if (fs.tryReadUtf8 === undefined) {
    throw new Error('the adapter under contract provides no tryReadUtf8');
  }
  return fs.tryReadUtf8(path);
}

/** Reason string shared by every permission-bit-enforcement row: only a real POSIX filesystem, run by a non-root user, refuses through the kernel's own permission check. */
const POSIX_NON_ROOT_ONLY = 'permission-bit enforcement is POSIX-only and requires a non-root user';

function isPermissionDeniedError(err: unknown): boolean {
  return err instanceof TsgitError && err.data.code === 'PERMISSION_DENIED';
}

function assertFileNotFound(err: unknown): void {
  expect(err).toBeInstanceOf(TsgitError);
  expect((err as TsgitError).data.code).toBe('FILE_NOT_FOUND');
}

function assertPermissionDenied(err: unknown): void {
  expect(err).toBeInstanceOf(TsgitError);
  expect((err as TsgitError).data.code).toBe('PERMISSION_DENIED');
}

function assertFileExists(err: unknown): void {
  expect(err).toBeInstanceOf(TsgitError);
  expect((err as TsgitError).data.code).toBe('FILE_EXISTS');
}

function assertNotADirectory(err: unknown): void {
  expect(err).toBeInstanceOf(TsgitError);
  expect((err as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
}

function assertDirectoryNotEmpty(err: unknown): void {
  expect(err).toBeInstanceOf(TsgitError);
  expect((err as TsgitError).data.code).toBe('DIRECTORY_NOT_EMPTY');
}

export function fileSystemContractTests(createSut: () => Promise<FileSystemContractEnv>): void {
  describe('FileSystem contract', () => {
    let env: FileSystemContractEnv;

    beforeEach(async () => {
      env = await createSut();
    });

    afterEach(async () => {
      await env.cleanup?.();
    });

    it('Given written file, When reading, Then returns same bytes', async () => {
      // Arrange
      const path = `${env.rootDir}/file.bin`;
      const data = new Uint8Array([1, 2, 3, 4, 5]);

      // Act
      await env.fs.write(path, data);
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(data);
    });

    it('Given written UTF-8 file, When readUtf8, Then returns same string', async () => {
      // Arrange
      const path = `${env.rootDir}/file.txt`;
      const content = 'hello world';

      // Act
      await env.fs.writeUtf8(path, content);
      const result = await env.fs.readUtf8(path);

      // Assert
      expect(result).toBe(content);
    });

    it('Given non-existent path, When read, Then throws FILE_NOT_FOUND', async () => {
      // Arrange
      const path = `${env.rootDir}/missing.bin`;

      // Act
      try {
        await env.fs.read(path);
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        // Assert
        assertFileNotFound(err);
      }
    });

    it('Given non-existent path, When stat, Then throws FILE_NOT_FOUND', async () => {
      // Arrange
      const path = `${env.rootDir}/missing.bin`;

      // Act
      try {
        await env.fs.stat(path);
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        // Assert
        assertFileNotFound(err);
      }
    });

    it('Given non-existent path, When exists, Then returns false', async () => {
      // Arrange
      const path = `${env.rootDir}/missing.bin`;

      // Act
      const result = await env.fs.exists(path);

      // Assert
      expect(result).toBe(false);
    });

    it('Given existing file, When exists, Then returns true', async () => {
      // Arrange
      const path = await env.getExistingInRoot();

      // Act
      const result = await env.fs.exists(path);

      // Assert
      expect(result).toBe(true);
    });

    it('Given written file, When stat, Then size matches data length', async () => {
      // Arrange
      const path = `${env.rootDir}/sized.bin`;
      const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);

      // Act
      await env.fs.write(path, data);
      const stat = await env.fs.stat(path);

      // Assert
      expect(stat.size).toBe(data.length);
    });

    it('Given written file, When stat, Then isFile is true', async () => {
      // Arrange
      const path = `${env.rootDir}/file.bin`;
      await env.fs.write(path, new Uint8Array([1]));

      // Act
      const stat = await env.fs.stat(path);

      // Assert
      expect(stat.isFile).toBe(true);
    });

    it('Given directory, When stat, Then isDirectory is true', async () => {
      // Arrange
      const path = `${env.rootDir}/subdir`;
      await env.fs.mkdir(path);

      // Act
      const stat = await env.fs.stat(path);

      // Assert
      expect(stat.isDirectory).toBe(true);
    });

    it('Given nested path, When write, Then creates parent directories', async () => {
      // Arrange
      const path = `${env.rootDir}/a/b/c.txt`;
      const data = new Uint8Array([42]);

      // Act
      await env.fs.write(path, data);
      const result = await env.fs.exists(path);

      // Assert
      expect(result).toBe(true);
    });

    it('Given existing file, When write, Then overwrites', async () => {
      // Arrange
      const path = `${env.rootDir}/overwrite.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3]));

      // Act
      await env.fs.write(path, new Uint8Array([9, 9]));
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(new Uint8Array([9, 9]));
    });

    it('Given a directory at the target path, When write, Then it refuses and the directory is intact', async () => {
      // Arrange
      const dir = `${env.rootDir}/write-leaf-dir`;
      const childData = new Uint8Array([1, 2, 3]);
      await env.fs.mkdir(dir);
      await env.fs.write(`${dir}/child.bin`, childData);

      // Act
      let caught: unknown;
      try {
        await env.fs.write(dir, new Uint8Array([9]));
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertPermissionDenied(caught);
      const names = (await env.fs.readdir(dir)).map((entry) => entry.name);
      expect(names).toContain('child.bin');
      expect(await env.fs.read(`${dir}/child.bin`)).toEqual(childData);
    });

    it('Given empty Uint8Array, When write then read, Then returns empty array', async () => {
      // Arrange
      const path = `${env.rootDir}/empty.bin`;

      // Act
      await env.fs.write(path, new Uint8Array());
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(new Uint8Array());
    });

    it('Given single-chunk async source, When writeStream then read, Then bytes are byte-identical', async () => {
      // Arrange
      const path = `${env.rootDir}/stream-single.bin`;
      const data = new Uint8Array([1, 2, 3, 4, 5]);
      async function* source() {
        yield data;
      }

      // Act
      await env.fs.writeStream(path, source());
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(data);
    });

    it('Given multi-chunk async source, When writeStream then read, Then bytes equal in-order concatenation', async () => {
      // Arrange
      const path = `${env.rootDir}/stream-multi.bin`;
      const chunk1 = new Uint8Array([10, 20, 30]);
      const chunk2 = new Uint8Array([40, 50]);
      const chunk3 = new Uint8Array([60]);
      async function* source() {
        yield chunk1;
        yield chunk2;
        yield chunk3;
      }

      // Act
      await env.fs.writeStream(path, source());
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(new Uint8Array([10, 20, 30, 40, 50, 60]));
    });

    it('Given nested path whose parent does not exist, When writeStream, Then creates parent dirs and file exists', async () => {
      // Arrange
      const path = `${env.rootDir}/deep/nested/stream.bin`;
      const data = new Uint8Array([42]);
      async function* source() {
        yield data;
      }

      // Act
      await env.fs.writeStream(path, source());

      // Assert
      expect(await env.fs.exists(path)).toBe(true);
      expect(await env.fs.read(path)).toEqual(data);
    });

    it('Given existing file, When writeStream, Then overwrites with new bytes', async () => {
      // Arrange
      const path = `${env.rootDir}/stream-overwrite.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3]));
      const newData = new Uint8Array([9, 9]);
      async function* source() {
        yield newData;
      }

      // Act
      await env.fs.writeStream(path, source());
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(newData);
    });

    it('Given file, When rm, Then file no longer exists', async () => {
      // Arrange
      const path = `${env.rootDir}/to-remove.bin`;
      await env.fs.write(path, new Uint8Array([1]));

      // Act
      await env.fs.rm(path);
      const result = await env.fs.exists(path);

      // Assert
      expect(result).toBe(false);
    });

    it('Given non-existent path, When rm, Then throws FILE_NOT_FOUND', async () => {
      // Arrange
      const path = `${env.rootDir}/nope.bin`;

      // Act
      try {
        await env.fs.rm(path);
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        // Assert
        assertFileNotFound(err);
      }
    });

    it('Given file, When rename, Then old path gone, new path exists with same data', async () => {
      // Arrange
      const src = `${env.rootDir}/src.bin`;
      const dst = `${env.rootDir}/dst.bin`;
      const data = new Uint8Array([1, 2, 3]);
      await env.fs.write(src, data);

      // Act
      await env.fs.rename(src, dst);

      // Assert
      expect(await env.fs.exists(src)).toBe(false);
      expect(await env.fs.exists(dst)).toBe(true);
      expect(await env.fs.read(dst)).toEqual(data);
    });

    it('Given rename to existing file, When rename, Then atomically replaces target', async () => {
      // Arrange
      const src = `${env.rootDir}/src.bin`;
      const dst = `${env.rootDir}/dst.bin`;
      const srcData = new Uint8Array([1, 2, 3]);
      await env.fs.write(src, srcData);
      await env.fs.write(dst, new Uint8Array([9, 9, 9]));

      // Act
      await env.fs.rename(src, dst);

      // Assert
      expect(await env.fs.exists(src)).toBe(false);
      expect(await env.fs.read(dst)).toEqual(srcData);
    });

    it('Given a directory at the destination, When rename, Then it refuses and neither side moves', async () => {
      // Arrange
      const src = `${env.rootDir}/rename-kind-src.bin`;
      const dst = `${env.rootDir}/rename-kind-dst-dir`;
      const data = new Uint8Array([1, 2, 3]);
      await env.fs.write(src, data);
      await env.fs.mkdir(dst);

      // Act
      let caught: unknown;
      try {
        await env.fs.rename(src, dst);
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertPermissionDenied(caught);
      expect(await env.fs.read(src)).toEqual(data);
      expect(await env.fs.readdir(dst)).toEqual([]);
    });

    it('Given a directory source and a file destination, When rename, Then it refuses and neither side moves', async () => {
      // Arrange
      const src = `${env.rootDir}/rename-kind-src-dir`;
      const dst = `${env.rootDir}/rename-kind-dst.bin`;
      const childData = new Uint8Array([4]);
      await env.fs.write(`${src}/child.bin`, childData);
      const dstData = new Uint8Array([9, 9]);
      await env.fs.write(dst, dstData);

      // Act
      let caught: unknown;
      try {
        await env.fs.rename(src, dst);
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertNotADirectory(caught);
      expect(await env.fs.read(dst)).toEqual(dstData);
      expect(await env.fs.read(`${src}/child.bin`)).toEqual(childData);
    });

    it('Given a directory source and a non-empty directory destination, When rename, Then it refuses and neither tree merges', async () => {
      // Arrange
      const src = `${env.rootDir}/rename-kind-src-dir2`;
      const dst = `${env.rootDir}/rename-kind-dst-dir2`;
      await env.fs.write(`${src}/a.bin`, new Uint8Array([1]));
      await env.fs.write(`${dst}/b.bin`, new Uint8Array([2]));

      // Act
      let caught: unknown;
      try {
        await env.fs.rename(src, dst);
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertDirectoryNotEmpty(caught);
      const srcEntries = await env.fs.readdir(src);
      const dstEntries = await env.fs.readdir(dst);
      expect(srcEntries.map((entry) => entry.name)).toEqual(['a.bin']);
      expect(dstEntries.map((entry) => entry.name)).toEqual(['b.bin']);
    });

    it('Given a directory source and an empty directory destination, When rename, Then the subtree lands at the destination', async () => {
      // Arrange
      const src = `${env.rootDir}/rename-kind-src-dir3`;
      const dst = `${env.rootDir}/rename-kind-dst-dir3`;
      const data = new Uint8Array([5, 6]);
      await env.fs.write(`${src}/child.bin`, data);
      await env.fs.mkdir(dst);

      // Act
      await env.fs.rename(src, dst);

      // Assert
      expect(await env.fs.read(`${dst}/child.bin`)).toEqual(data);
      expect(await env.fs.exists(src)).toBe(false);
    });

    it('Given src === dst for a file, When rename, Then it resolves and the entry is unchanged', async () => {
      // Arrange
      const path = `${env.rootDir}/rename-kind-same.bin`;
      const data = new Uint8Array([7, 8]);
      await env.fs.write(path, data);

      // Act
      await env.fs.rename(path, path);

      // Assert
      expect(await env.fs.read(path)).toEqual(data);
    });

    it('Given src === dst for a non-empty directory, When rename, Then it resolves and every child is still reachable', async () => {
      // Arrange
      const dir = `${env.rootDir}/rename-kind-same-dir`;
      const data = new Uint8Array([9]);
      await env.fs.write(`${dir}/child.bin`, data);

      // Act
      await env.fs.rename(dir, dir);

      // Assert
      expect(await env.fs.read(`${dir}/child.bin`)).toEqual(data);
    });

    describe('Given the optional renameDirectory', () => {
      it('Given a directory holding a file, an empty subdirectory and a nested file, When renameDirectory moves it, Then every entry sits under the destination and the source is gone', async () => {
        // Arrange
        const src = `${env.rootDir}/rd-src`;
        const dst = `${env.rootDir}/rd-dst`;
        const top = new Uint8Array([1, 2]);
        const nested = new Uint8Array([3]);
        await env.fs.write(`${src}/a.bin`, top);
        await env.fs.mkdir(`${src}/emp`);
        await env.fs.write(`${src}/s/b.bin`, nested);

        // Act
        await renameDirectory(env.fs, src, dst);

        // Assert
        expect(await env.fs.read(`${dst}/a.bin`)).toEqual(top);
        expect(await env.fs.read(`${dst}/s/b.bin`)).toEqual(nested);
        expect(await env.fs.exists(`${dst}/emp`)).toBe(true);
        expect(await env.fs.exists(src)).toBe(false);
      });

      it('Given a directory, When renameDirectory targets a path inside it, Then it refuses UNSUPPORTED_OPERATION and nothing moves', async () => {
        // Arrange
        const src = `${env.rootDir}/rd-self`;
        const data = new Uint8Array([7]);
        await env.fs.write(`${src}/a.bin`, data);
        let caught: unknown;

        // Act
        try {
          await renameDirectory(env.fs, src, `${src}/inner`);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const { data: errData } = caught as TsgitError;
        expect(errData.code).toBe('UNSUPPORTED_OPERATION');
        expect((errData as { operation?: unknown }).operation).toBe('filesystem');
        expect(typeof (errData as { reason?: unknown }).reason).toBe('string');
        expect(await env.fs.read(`${src}/a.bin`)).toEqual(data);
        expect(await env.fs.exists(`${src}/inner`)).toBe(false);
      });

      it('Given no entry at the source, When renameDirectory, Then it refuses FILE_NOT_FOUND', async () => {
        // Arrange
        const src = `${env.rootDir}/rd-missing`;
        let caught: unknown;

        // Act
        try {
          await renameDirectory(env.fs, src, `${env.rootDir}/rd-missing-dst`);
        } catch (err) {
          caught = err;
        }

        // Assert
        assertFileNotFound(caught);
      });
    });

    it('Given existing file, When writeExclusive, Then throws FILE_EXISTS', async () => {
      // Arrange
      const path = await env.getExistingInRoot();

      // Act
      try {
        await env.fs.writeExclusive(path, new Uint8Array([1]));
        expect.fail('expected FILE_EXISTS');
      } catch (err) {
        // Assert
        assertFileExists(err);
      }
    });

    it('Given non-existent path, When writeExclusive, Then creates file', async () => {
      // Arrange
      const path = `${env.rootDir}/new-exclusive.bin`;
      const data = new Uint8Array([1, 2, 3]);

      // Act
      await env.fs.writeExclusive(path, data);

      // Assert
      expect(await env.fs.read(path)).toEqual(data);
    });

    it('Given an existing directory, When writeExclusive, Then throws FILE_EXISTS', async () => {
      // Arrange
      const path = `${env.rootDir}/existing-dir`;
      await env.fs.mkdir(path);

      // Act
      try {
        await env.fs.writeExclusive(path, new Uint8Array([1]));
        expect.fail('expected FILE_EXISTS');
      } catch (err) {
        // Assert
        assertFileExists(err);
      }
    });

    it('Given a file at the immediate parent, When writeExclusive, Then throws NOT_A_DIRECTORY and leaves the parent file intact', async () => {
      // Arrange
      const parent = `${env.rootDir}/parent.bin`;
      await env.fs.write(parent, new Uint8Array([1]));

      // Act
      let caught: unknown;
      try {
        await env.fs.writeExclusive(`${parent}/leaf.bin`, new Uint8Array([2]));
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertNotADirectory(caught);
      expect(await env.fs.read(parent)).toEqual(new Uint8Array([1]));
    });

    it('Given a file at a grandparent path segment, When writeExclusive, Then throws NOT_A_DIRECTORY and records no intermediate directory', async () => {
      // Arrange
      const grandparent = `${env.rootDir}/grandparent.bin`;
      await env.fs.write(grandparent, new Uint8Array([1]));
      const path = `${grandparent}/mid/leaf.bin`;

      // Act
      let caught: unknown;
      try {
        await env.fs.writeExclusive(path, new Uint8Array([2]));
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert — refused, and neither driver recorded the intermediate directory on the
      // way (Node's mkdir -p stops at the file; memory validates the whole chain before
      // adding), so probing it fails on both: NOT_A_DIRECTORY on Node, FILE_NOT_FOUND on memory.
      assertNotADirectory(caught);
      let probe: unknown;
      try {
        await env.fs.lstat(`${grandparent}/mid`);
      } catch (err) {
        probe = err;
      }
      expect(probe).toBeInstanceOf(TsgitError);
      expect(['NOT_A_DIRECTORY', 'FILE_NOT_FOUND']).toContain((probe as TsgitError).data.code);
    });

    it('Given file with known content, When readSlice(0, 3), Then returns first 3 bytes', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array([10, 20, 30, 40, 50]));

      // Act
      const result = await env.fs.readSlice(path, 0, 3);

      // Assert
      expect(result).toEqual(new Uint8Array([10, 20, 30]));
    });

    it('Given file with known content, When readSlice(5, 3), Then returns bytes at offset 5', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

      // Act
      const result = await env.fs.readSlice(path, 5, 3);

      // Assert
      expect(result).toEqual(new Uint8Array([5, 6, 7]));
    });

    it('Given readSlice with offset beyond EOF, When reading, Then returns empty array', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array(10));

      // Act
      const result = await env.fs.readSlice(path, 100, 5);

      // Assert
      expect(result).toEqual(new Uint8Array());
    });

    it('Given readSlice with negative offset, When reading, Then throws PERMISSION_DENIED', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3]));

      // Act
      try {
        await env.fs.readSlice(path, -1, 1);
        expect.fail('expected PERMISSION_DENIED');
      } catch (err) {
        // Assert
        assertPermissionDenied(err);
      }
    });

    it('Given non-existent file, When readSlice, Then throws FILE_NOT_FOUND', async () => {
      // Arrange
      const path = `${env.rootDir}/missing.bin`;

      // Act
      try {
        await env.fs.readSlice(path, 0, 1);
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        // Assert
        assertFileNotFound(err);
      }
    });

    it('Given directory with files, When readdir, Then returns entries with correct names and isFile flags', async () => {
      // Arrange
      const dir = `${env.rootDir}/listing`;
      await env.fs.mkdir(dir);
      await env.fs.write(`${dir}/a.txt`, new Uint8Array([1]));
      await env.fs.write(`${dir}/b.txt`, new Uint8Array([2]));
      await env.fs.write(`${dir}/c.txt`, new Uint8Array([3]));

      // Act
      const entries = await env.fs.readdir(dir);

      // Assert
      const names = entries.map((e) => e.name).sort();
      expect(names).toEqual(['a.txt', 'b.txt', 'c.txt']);
      for (const entry of entries) {
        expect(entry.isFile).toBe(true);
        expect(entry.isDirectory).toBe(false);
        expect(entry.isSymbolicLink).toBe(false);
      }
    });

    it("Given freshly-mkdir'd empty subdirectory, When readdir, Then returns empty array", async () => {
      // Arrange
      const dir = `${env.rootDir}/empty-dir`;
      await env.fs.mkdir(dir);

      // Act
      const entries = await env.fs.readdir(dir);

      // Assert
      expect(entries).toEqual([]);
    });

    it('Given non-directory path, When readdir, Then throws NOT_A_DIRECTORY', async () => {
      // Arrange
      const path = `${env.rootDir}/not-a-dir.txt`;
      await env.fs.write(path, new Uint8Array([1]));

      // Act
      try {
        await env.fs.readdir(path);
        expect.fail('expected NOT_A_DIRECTORY');
      } catch (err) {
        // Assert
        assertNotADirectory(err);
      }
    });

    it('Given file of 10 bytes, When readSlice(8, 5), Then returns 2 bytes', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

      // Act
      const result = await env.fs.readSlice(path, 8, 5);

      // Assert
      expect(result).toEqual(new Uint8Array([8, 9]));
    });

    it('Given readSlice with negative length, When reading, Then throws PERMISSION_DENIED', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3]));

      // Act
      try {
        await env.fs.readSlice(path, 0, -1);
        expect.fail('expected PERMISSION_DENIED');
      } catch (err) {
        // Assert
        assertPermissionDenied(err);
      }
    });

    it('Given readSlice(0, 0), When reading, Then returns empty array', async () => {
      // Arrange
      const path = `${env.rootDir}/slice.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3]));

      // Act
      const result = await env.fs.readSlice(path, 0, 0);

      // Assert
      expect(result).toEqual(new Uint8Array());
    });

    describe('Given a regular file occupies the mkdir target', () => {
      for (const { label, leaf } of [
        { label: 'the file itself', leaf: 'mkdir-file.txt' },
        { label: 'a symlink to the file', leaf: 'mkdir-file-link' },
      ]) {
        it(`When mkdir is called on ${label}, Then it refuses FILE_EXISTS as POSIX mkdir does and keeps the occupant`, async () => {
          // Arrange
          await env.fs.write(`${env.rootDir}/mkdir-file.txt`, new Uint8Array([1]));
          await env.fs.symlink('mkdir-file.txt', `${env.rootDir}/mkdir-file-link`);

          // Act
          let caught: unknown;
          try {
            await env.fs.mkdir(`${env.rootDir}/${leaf}`);
          } catch (err) {
            caught = err;
          }

          // Assert
          assertFileExists(caught);
          expect(await env.fs.read(`${env.rootDir}/${leaf}`)).toEqual(new Uint8Array([1]));
        });
      }
    });

    it('Given symlink, When lstat, Then isSymbolicLink is true', async () => {
      // Arrange
      const target = `${env.rootDir}/target.txt`;
      const link = `${env.rootDir}/link.txt`;
      await env.fs.write(target, new Uint8Array([1]));
      await env.fs.symlink(target, link);

      // Act
      const stat = await env.fs.lstat(link);

      // Assert
      expect(stat.isSymbolicLink).toBe(true);
    });

    it('Given symlink, When stat, Then follows symlink (returns target stat)', async () => {
      // Arrange
      const target = `${env.rootDir}/target.txt`;
      const link = `${env.rootDir}/link.txt`;
      await env.fs.write(target, new Uint8Array([1, 2, 3]));
      await env.fs.symlink(target, link);

      // Act
      const stat = await env.fs.stat(link);

      // Assert
      expect(stat.isFile).toBe(true);
      expect(stat.isSymbolicLink).toBe(false);
      expect(stat.size).toBe(3);
    });

    it('Given a relative symlink to a file in the same directory, When reading through it, Then every read surface returns the target bytes', async () => {
      // Arrange
      const target = `${env.rootDir}/sub/target.txt`;
      const link = `${env.rootDir}/sub/link.txt`;
      const data = new Uint8Array([10, 20, 30, 40]);
      await env.fs.write(target, data);
      await env.fs.symlink('target.txt', link);

      // Act
      const bytes = await env.fs.read(link);
      const text = await env.fs.readUtf8(link);
      const slice = await env.fs.readSlice(link, 1, 2);
      const stat = await env.fs.stat(link);
      const exists = await env.fs.exists(link);
      const lstat = await env.fs.lstat(link);

      // Assert
      expect(bytes).toEqual(data);
      expect(text).toBe(new TextDecoder().decode(data));
      expect(slice).toEqual(new Uint8Array([20, 30]));
      expect(stat.size).toBe(data.length);
      expect(exists).toBe(true);
      expect(lstat.isSymbolicLink).toBe(true);
    });

    it("Given a relative symlink pointing one directory up, When reading through it, Then it resolves against the link's own directory", async () => {
      // Arrange
      const top = `${env.rootDir}/top.txt`;
      const up = `${env.rootDir}/sub/up.txt`;
      const data = new Uint8Array([1, 2, 3]);
      await env.fs.write(top, data);
      await env.fs.symlink('../top.txt', up);

      // Act
      const result = await env.fs.read(up);

      // Assert
      expect(result).toEqual(data);
    });

    it('Given a two-hop chain of relative symlinks, When reading through it, Then it reaches the final target', async () => {
      // Arrange
      const target = `${env.rootDir}/sub/final.txt`;
      const firstHop = `${env.rootDir}/sub/first-hop`;
      const secondHop = `${env.rootDir}/sub/second-hop`;
      const data = new Uint8Array([9, 9]);
      await env.fs.write(target, data);
      await env.fs.symlink('final.txt', firstHop);
      await env.fs.symlink('first-hop', secondHop);

      // Act
      const result = await env.fs.read(secondHop);

      // Assert
      expect(result).toEqual(data);
    });

    it('Given a dangling relative symlink, When checking existence or reading, Then it reports absent', async () => {
      // Arrange
      const link = `${env.rootDir}/sub/dangling.txt`;
      await env.fs.symlink('missing.txt', link);

      // Act
      const exists = await env.fs.exists(link);
      let caught: unknown;
      try {
        await env.fs.read(link);
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(exists).toBe(false);
      assertFileNotFound(caught);
    });

    it('Given a relative symlink to a directory, When listing it or reading its stat, Then it behaves as the target directory', async () => {
      // Arrange
      const dir = `${env.rootDir}/sub/dir`;
      const link = `${env.rootDir}/sub/dir-link`;
      await env.fs.mkdir(dir);
      await env.fs.write(`${dir}/inner.txt`, new Uint8Array([1]));
      await env.fs.symlink('dir', link);

      // Act
      const entries = await env.fs.readdir(link);
      const stat = await env.fs.stat(link);

      // Assert
      expect(entries.map((entry) => entry.name)).toEqual(['inner.txt']);
      expect(stat.isDirectory).toBe(true);
    });

    it('Given a symlinked intermediate directory, When reading through a path beneath it, Then every read surface reaches the real file', async () => {
      // Arrange
      const real = `${env.rootDir}/real`;
      const linkDir = `${env.rootDir}/sub/link-dir`;
      const data = new Uint8Array([5, 6, 7]);
      await env.fs.write(`${real}/f.txt`, data);
      await env.fs.symlink('../real', linkDir);
      const through = `${linkDir}/f.txt`;

      // Act
      const bytes = await env.fs.read(through);
      const text = await env.fs.readUtf8(through);
      const slice = await env.fs.readSlice(through, 0, 2);
      const stat = await env.fs.stat(through);
      const exists = await env.fs.exists(through);
      const lstat = await env.fs.lstat(through);
      const entries = await env.fs.readdir(linkDir);
      const handle = await env.fs.openWithNoFollow(through, 'read');

      // Assert
      try {
        expect(bytes).toEqual(data);
        expect(text).toBe(new TextDecoder().decode(data));
        expect(slice).toEqual(new Uint8Array([5, 6]));
        expect(stat.size).toBe(data.length);
        expect(exists).toBe(true);
        expect(lstat.isFile).toBe(true);
        expect(entries.map((entry) => entry.name)).toEqual(['f.txt']);
      } finally {
        await handle.close();
      }
    });

    it('Given a symlinked intermediate directory, When writing through a path beneath it, Then the bytes land at the real path', async () => {
      // Arrange
      const real = `${env.rootDir}/write-real`;
      const linkDir = `${env.rootDir}/sub/write-link-dir`;
      await env.fs.mkdir(real);
      await env.fs.writeUtf8(`${real}/au.txt`, 'existing ');
      await env.fs.symlink('../write-real', linkDir);
      const writeData = new Uint8Array([1]);
      const exclusiveData = new Uint8Array([2]);
      const streamData = new Uint8Array([3]);
      async function* source() {
        yield streamData;
      }

      // Act
      await env.fs.write(`${linkDir}/w.bin`, writeData);
      await env.fs.writeExclusive(`${linkDir}/we.bin`, exclusiveData);
      await env.fs.writeUtf8(`${linkDir}/wu.txt`, 'utf8');
      await env.fs.append(`${linkDir}/au.txt`, encode('appended'));
      await env.fs.writeStream(`${linkDir}/ws.bin`, source());

      // Assert
      expect(await env.fs.read(`${real}/w.bin`)).toEqual(writeData);
      expect(await env.fs.read(`${real}/we.bin`)).toEqual(exclusiveData);
      expect(await env.fs.readUtf8(`${real}/wu.txt`)).toBe('utf8');
      expect(await env.fs.readUtf8(`${real}/au.txt`)).toBe('existing appended');
      expect(await env.fs.read(`${real}/ws.bin`)).toEqual(streamData);
    });

    it('Given a symlinked intermediate directory, When creating a nested symlink or directory beneath it, Then they land under the real path, missing parents included', async () => {
      // Arrange
      const real = `${env.rootDir}/create-real`;
      const linkDir = `${env.rootDir}/sub/create-link-dir`;
      await env.fs.mkdir(real);
      await env.fs.write(`${real}/target.txt`, new Uint8Array([1]));
      await env.fs.symlink('../create-real', linkDir);

      // Act
      await env.fs.symlink('target.txt', `${linkDir}/shortcut`);
      await env.fs.mkdir(`${linkDir}/deep/new`);

      // Assert
      expect(await env.fs.readlink(`${real}/shortcut`)).toBe('target.txt');
      expect((await env.fs.stat(`${real}/deep/new`)).isDirectory).toBe(true);
    });

    it('Given a symlinked intermediate directory, When renaming an entry within it, Then the entry moves under the real path', async () => {
      // Arrange
      const real = `${env.rootDir}/rename-real`;
      const linkDir = `${env.rootDir}/sub/rename-link-dir`;
      const data = new Uint8Array([8]);
      await env.fs.write(`${real}/a.bin`, data);
      await env.fs.symlink('../rename-real', linkDir);

      // Act
      await env.fs.rename(`${linkDir}/a.bin`, `${linkDir}/b.bin`);

      // Assert
      expect(await env.fs.exists(`${real}/a.bin`)).toBe(false);
      expect(await env.fs.read(`${real}/b.bin`)).toEqual(data);
    });

    it('Given a symlinked intermediate directory, When atomicRename moves an entry within it, Then the entry moves under the real path', async () => {
      // Arrange
      const real = `${env.rootDir}/atomic-real`;
      const linkDir = `${env.rootDir}/sub/atomic-link-dir`;
      const data = new Uint8Array([9]);
      await env.fs.write(`${real}/a.bin`, data);
      await env.fs.symlink('../atomic-real', linkDir);

      // Act
      await env.fs.atomicRename?.(`${linkDir}/a.bin`, `${linkDir}/b.bin`);

      // Assert
      expect(await env.fs.exists(`${real}/a.bin`)).toBe(false);
      expect(await env.fs.read(`${real}/b.bin`)).toEqual(data);
    });

    it('Given a symlinked intermediate directory, When removing an entry beneath it, Then the real entry is removed', async () => {
      // Arrange
      const real = `${env.rootDir}/rm-real`;
      const linkDir = `${env.rootDir}/sub/rm-link-dir`;
      await env.fs.write(`${real}/gone.bin`, new Uint8Array([1]));
      await env.fs.symlink('../rm-real', linkDir);

      // Act
      await env.fs.rm(`${linkDir}/gone.bin`);

      // Assert
      expect(await env.fs.exists(`${real}/gone.bin`)).toBe(false);
    });

    it('Given a symlinked intermediate directory holding a nested tree, When rmRecursive removes a path beneath it, Then the real subtree is removed', async () => {
      // Arrange
      const real = `${env.rootDir}/rm-recursive-real`;
      const linkDir = `${env.rootDir}/sub/rm-recursive-link-dir`;
      await env.fs.write(`${real}/deep/inner.bin`, new Uint8Array([1]));
      await env.fs.symlink('../rm-recursive-real', linkDir);

      // Act
      await env.fs.rmRecursive(`${linkDir}/deep`);

      // Assert
      expect(await env.fs.exists(`${real}/deep`)).toBe(false);
      expect(await env.fs.exists(real)).toBe(true);
    });

    it('Given a symlinked intermediate directory, When opening a path beneath it with openWithNoFollow in write mode, Then the real file is updated', async () => {
      // Arrange
      const real = `${env.rootDir}/open-write-real`;
      const linkDir = `${env.rootDir}/sub/open-write-link-dir`;
      await env.fs.write(`${real}/f.bin`, new Uint8Array([0, 0]));
      await env.fs.symlink('../open-write-real', linkDir);

      // Act
      const handle = await env.fs.openWithNoFollow(`${linkDir}/f.bin`, 'write');
      try {
        await handle.write(new Uint8Array([7, 7]));
      } finally {
        await handle.close();
      }

      // Assert
      expect(await env.fs.read(`${real}/f.bin`)).toEqual(new Uint8Array([7, 7]));
    });

    it('Given a two-hop chain of symlinked intermediate directories, When reading through it, Then it reaches the real file', async () => {
      // Arrange
      const real = `${env.rootDir}/chain-real`;
      const linkDir = `${env.rootDir}/sub/chain-link-dir`;
      const chainLink = `${env.rootDir}/sub/chain-link2`;
      const data = new Uint8Array([3, 1, 4]);
      await env.fs.write(`${real}/f.txt`, data);
      await env.fs.symlink('../chain-real', linkDir);
      await env.fs.symlink('chain-link-dir', chainLink);

      // Act
      const result = await env.fs.read(`${chainLink}/f.txt`);

      // Assert
      expect(result).toEqual(data);
    });

    it('Given a symlink to a directory occupies the write target, When write is called, Then it still refuses PERMISSION_DENIED', async () => {
      // Arrange
      const real = `${env.rootDir}/leaf-real`;
      const linkDir = `${env.rootDir}/sub/leaf-link-dir`;
      await env.fs.mkdir(real);
      await env.fs.symlink('../leaf-real', linkDir);

      // Act
      let caught: unknown;
      try {
        await env.fs.write(linkDir, new Uint8Array([1]));
        expect.fail('expected a refusal');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertPermissionDenied(caught);
    });

    it('Given a symlink to a directory, When rmRecursive removes it, Then the link is removed and the real directory is kept', async () => {
      // Arrange
      const real = `${env.rootDir}/leaf-rm-real`;
      const link = `${env.rootDir}/sub/leaf-rm-link`;
      await env.fs.mkdir(real);
      await env.fs.symlink('../leaf-rm-real', link);

      // Act
      await env.fs.rmRecursive(link);

      // Assert
      expect(await env.fs.exists(link)).toBe(false);
      expect(await env.fs.exists(real)).toBe(true);
    });

    it('Given a symlink to an existing directory occupies the mkdir target, When mkdir is called, Then it resolves without creating anything and the link is kept', async () => {
      // Arrange
      const real = `${env.rootDir}/mkdir-real`;
      const link = `${env.rootDir}/sub/mkdir-link`;
      await env.fs.mkdir(real);
      await env.fs.symlink('../mkdir-real', link);

      // Act
      await env.fs.mkdir(link);

      // Assert
      expect((await env.fs.lstat(link)).isSymbolicLink).toBe(true);
      expect(await env.fs.readdir(real)).toEqual([]);
    });

    it('Given a dangling symlink occupies the mkdir target, When mkdir is called, Then it refuses FILE_NOT_FOUND and creates nothing', async () => {
      // Arrange
      const link = `${env.rootDir}/sub/mkdir-dangling`;
      await env.fs.symlink('missing-dir', link);

      // Act
      let caught: unknown;
      try {
        await env.fs.mkdir(link);
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertFileNotFound(caught);
      expect(await env.fs.exists(`${env.rootDir}/sub/missing-dir`)).toBe(false);
    });

    it('Given a mutual symlink loop occupies the mkdir target, When mkdir is called, Then it refuses PERMISSION_DENIED', async (ctx) => {
      ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

      // Arrange
      const linkA = `${env.rootDir}/sub/mkdir-loop-a`;
      const linkB = `${env.rootDir}/sub/mkdir-loop-b`;
      await env.fs.symlink('mkdir-loop-b', linkA);
      await env.fs.symlink('mkdir-loop-a', linkB);

      // Act
      let caught: unknown;
      try {
        await env.fs.mkdir(linkA);
        expect.fail('expected PERMISSION_DENIED');
      } catch (err) {
        caught = err;
      }

      // Assert
      assertPermissionDenied(caught);
    });

    it('Given nested path, When writeUtf8, Then creates parent directories', async () => {
      // Arrange
      const path = `${env.rootDir}/x/y/z.txt`;

      // Act
      await env.fs.writeUtf8(path, 'nested');

      // Assert
      expect(await env.fs.readUtf8(path)).toBe('nested');
    });

    it('Given non-existent path, When append, Then creates the file with the content', async () => {
      // Arrange
      const path = `${env.rootDir}/append-new.txt`;

      // Act
      await env.fs.append(path, encode('first line\n'));

      // Assert
      expect(await env.fs.readUtf8(path)).toBe('first line\n');
    });

    it('Given nested path, When append, Then creates parent directories', async () => {
      // Arrange
      const path = `${env.rootDir}/logs/refs/heads/main`;

      // Act
      await env.fs.append(path, encode('entry\n'));

      // Assert
      expect(await env.fs.readUtf8(path)).toBe('entry\n');
    });

    it('Given an existing file, When append, Then content is appended after the existing data', async () => {
      // Arrange
      const path = `${env.rootDir}/append-existing.txt`;
      await env.fs.writeUtf8(path, 'first\n');

      // Act
      await env.fs.append(path, encode('second\n'));

      // Assert
      expect(await env.fs.readUtf8(path)).toBe('first\nsecond\n');
    });

    it('Given a file holding a byte that is not UTF-8, When append, Then the stored bytes are kept', async () => {
      // Arrange
      const path = `${env.rootDir}/append-raw.txt`;
      await env.fs.write(path, new Uint8Array([0x63, 0xe9, 0x0a]));

      // Act
      await env.fs.append(path, new Uint8Array([0x78, 0x0a]));

      // Assert
      expect(await env.fs.read(path)).toEqual(new Uint8Array([0x63, 0xe9, 0x0a, 0x78, 0x0a]));
    });

    it('Given a missing file, When append is given bytes that are not UTF-8, Then the file holds those bytes', async () => {
      // Arrange
      const path = `${env.rootDir}/append-raw-new.txt`;

      // Act
      await env.fs.append(path, new Uint8Array([0xe9, 0x0a]));

      // Assert
      expect(await env.fs.read(path)).toEqual(new Uint8Array([0xe9, 0x0a]));
    });

    it('Given sequential append calls, When reading, Then all writes accumulate in order', async () => {
      // Arrange
      const path = `${env.rootDir}/append-seq.txt`;

      // Act
      await env.fs.append(path, encode('a\n'));
      await env.fs.append(path, encode('b\n'));
      await env.fs.append(path, encode('c\n'));

      // Assert
      expect(await env.fs.readUtf8(path)).toBe('a\nb\nc\n');
    });

    it('Given empty directory, When rm, Then the directory is removed', async () => {
      // Arrange
      const dir = `${env.rootDir}/rm-empty-dir`;
      await env.fs.mkdir(dir);

      // Act
      await env.fs.rm(dir);

      // Assert
      expect(await env.fs.exists(dir)).toBe(false);
    });

    it('Given non-empty directory, When rm, Then throws a TsgitError', async () => {
      // Arrange
      const dir = `${env.rootDir}/non-empty`;
      await env.fs.mkdir(dir);
      await env.fs.write(`${dir}/inside.txt`, new Uint8Array([1]));

      // Act
      let caught: unknown;
      try {
        await env.fs.rm(dir);
      } catch (err) {
        caught = err;
      }

      // Assert — exact code is platform-dependent (Node returns ENOTEMPTY, mapped to
      // DIRECTORY_NOT_EMPTY; other adapters may surface NOT_A_DIRECTORY or similar).
      // What matters is that a structured TsgitError is thrown, not the loose fact of throwing.
      expect(caught).toBeInstanceOf(TsgitError);
    });

    describe('Given the optional rmdir', () => {
      const rmdirOf = (env: FileSystemContractEnv): ((path: string) => Promise<void>) => {
        const { rmdir } = env.fs;
        if (rmdir === undefined) throw new Error('the adapter under test must provide rmdir');
        return (path) => rmdir.call(env.fs, path);
      };
      const codeOf = async (run: () => Promise<void>): Promise<unknown> => {
        try {
          await run();
        } catch (err) {
          return err instanceof TsgitError ? errorDataCode(err) : err;
        }
        return undefined;
      };

      it('Given an empty directory, When rmdir, Then the directory is removed', async () => {
        // Arrange
        const dir = `${env.rootDir}/rmdir-empty`;
        await env.fs.mkdir(dir);
        const sut = rmdirOf(env);

        // Act
        await sut(dir);

        // Assert
        expect(await env.fs.exists(dir)).toBe(false);
      });

      it('Given a non-empty directory, When rmdir, Then it refuses DIRECTORY_NOT_EMPTY and keeps the entry', async () => {
        // Arrange
        const dir = `${env.rootDir}/rmdir-full`;
        await env.fs.mkdir(dir);
        await env.fs.write(`${dir}/inside.txt`, new Uint8Array([1]));
        const sut = rmdirOf(env);

        // Act
        const result = await codeOf(() => sut(dir));

        // Assert
        expect(result).toBe('DIRECTORY_NOT_EMPTY');
        expect(await env.fs.exists(`${dir}/inside.txt`)).toBe(true);
      });

      it('Given a file, When rmdir, Then it refuses NOT_A_DIRECTORY and keeps the file', async () => {
        // Arrange
        const file = `${env.rootDir}/rmdir-file.txt`;
        await env.fs.write(file, new Uint8Array([1]));
        const sut = rmdirOf(env);

        // Act
        const result = await codeOf(() => sut(file));

        // Assert
        expect(result).toBe('NOT_A_DIRECTORY');
        expect(await env.fs.exists(file)).toBe(true);
      });

      it('Given an absent path, When rmdir, Then it refuses FILE_NOT_FOUND', async () => {
        // Arrange
        const sut = rmdirOf(env);

        // Act
        const result = await codeOf(() => sut(`${env.rootDir}/rmdir-absent`));

        // Assert
        expect(result).toBe('FILE_NOT_FOUND');
      });

      it('Given a symlink to an empty directory, When rmdir, Then it refuses NOT_A_DIRECTORY and leaves link and target', async () => {
        // Arrange
        const target = `${env.rootDir}/rmdir-link-target`;
        const link = `${env.rootDir}/rmdir-link`;
        await env.fs.mkdir(target);
        await env.fs.symlink('rmdir-link-target', link);
        const sut = rmdirOf(env);

        // Act
        const result = await codeOf(() => sut(link));

        // Assert
        expect(result).toBe('NOT_A_DIRECTORY');
        expect((await env.fs.lstat(link)).isSymbolicLink).toBe(true);
        expect((await env.fs.lstat(target)).isDirectory).toBe(true);
      });
    });

    it('Given symlink(target=escape, path=in-root), Then SUCCEEDS (port does not validate target)', async () => {
      // Arrange
      const link = `${env.rootDir}/escaping-link`;

      // Act
      await env.fs.symlink('../../../escape', link);

      // Assert
      const stat = await env.fs.lstat(link);
      expect(stat.isSymbolicLink).toBe(true);
    });

    it('Given empty directory, When rmRecursive, Then directory is removed', async () => {
      // Arrange
      const dir = `${env.rootDir}/rm-empty`;
      await env.fs.mkdir(dir);

      // Act
      await env.fs.rmRecursive(dir);

      // Assert
      expect(await env.fs.exists(dir)).toBe(false);
    });

    it('Given missing path, When rmRecursive, Then resolves without error (idempotent)', async () => {
      // Arrange
      const path = `${env.rootDir}/never-existed`;

      // Act + Assert — must not throw.
      await env.fs.rmRecursive(path);
      expect(await env.fs.exists(path)).toBe(false);
    });

    it('Given nested tree, When rmRecursive at root, Then everything under it is removed', async () => {
      // Arrange
      const root = `${env.rootDir}/rm-tree`;
      await env.fs.write(`${root}/a/b/c.txt`, new Uint8Array([1]));
      await env.fs.write(`${root}/a/d.txt`, new Uint8Array([2]));
      await env.fs.write(`${root}/e.txt`, new Uint8Array([3]));

      // Act
      await env.fs.rmRecursive(root);

      // Assert
      expect(await env.fs.exists(root)).toBe(false);
      expect(await env.fs.exists(`${root}/a/b/c.txt`)).toBe(false);
      expect(await env.fs.exists(`${root}/a/d.txt`)).toBe(false);
      expect(await env.fs.exists(`${root}/e.txt`)).toBe(false);
    });

    it('Given single file, When rmRecursive, Then file is removed', async () => {
      // Arrange
      const path = `${env.rootDir}/lone.txt`;
      await env.fs.write(path, new Uint8Array([7]));

      // Act
      await env.fs.rmRecursive(path);

      // Assert
      expect(await env.fs.exists(path)).toBe(false);
    });

    it('Given regular file, When openWithNoFollow(read), Then can read its bytes', async () => {
      // Arrange
      const path = `${env.rootDir}/nofollow-read.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3, 4, 5]));

      // Act
      const handle = await env.fs.openWithNoFollow(path, 'read');
      try {
        const buffer = new Uint8Array(5);
        const bytes = await handle.read(buffer, 0, 5, 0);

        // Assert
        expect(bytes).toBe(5);
        expect(buffer).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
      } finally {
        await handle.close();
      }
    });

    it('Given opened FileHandle, When stat is called, Then returns size matching file', async () => {
      // Arrange
      const path = `${env.rootDir}/nofollow-stat.bin`;
      await env.fs.write(path, new Uint8Array([1, 2, 3]));
      const handle = await env.fs.openWithNoFollow(path, 'read');

      // Act
      try {
        const stat = await handle.stat();

        // Assert
        expect(stat.size).toBe(3);
        expect(stat.isFile).toBe(true);
      } finally {
        await handle.close();
      }
    });

    it('Given opened FileHandle in write mode, When write is called, Then file content is updated', async () => {
      // Arrange
      const path = `${env.rootDir}/nofollow-write.bin`;
      await env.fs.write(path, new Uint8Array([0, 0, 0]));
      const handle = await env.fs.openWithNoFollow(path, 'write');

      // Act
      try {
        await handle.write(new Uint8Array([9, 9, 9]));
      } finally {
        await handle.close();
      }
      const result = await env.fs.read(path);

      // Assert
      expect(result).toEqual(new Uint8Array([9, 9, 9]));
    });

    it('Given non-existent path, When openWithNoFollow(read), Then throws FILE_NOT_FOUND', async () => {
      // Arrange
      const path = `${env.rootDir}/missing-nofollow.bin`;

      // Act
      try {
        await env.fs.openWithNoFollow(path, 'read');
        expect.fail('expected FILE_NOT_FOUND');
      } catch (err) {
        // Assert
        assertFileNotFound(err);
      }
    });

    it('Given closed FileHandle, When close is called again, Then resolves (idempotent)', async () => {
      // Arrange
      const path = `${env.rootDir}/nofollow-close.bin`;
      await env.fs.write(path, new Uint8Array([1]));
      const handle = await env.fs.openWithNoFollow(path, 'read');

      // Act
      await handle.close();

      // Assert — second close must not throw.
      await handle.close();
    });

    describe('security matrix', () => {
      for (const { name, invoke } of pathCalls) {
        it(`Given ${name} with .. traversal escaping root, Then throws PERMISSION_DENIED`, async () => {
          try {
            await invoke(env, '../outside-root');
            expect.fail('expected PERMISSION_DENIED');
          } catch (err) {
            assertPermissionDenied(err);
          }
        });

        it(`Given ${name} with sibling-directory path, Then throws PERMISSION_DENIED`, async () => {
          const sibling = await env.getRootDirSibling();
          try {
            await invoke(env, sibling);
            expect.fail('expected PERMISSION_DENIED');
          } catch (err) {
            assertPermissionDenied(err);
          }
        });
      }
    });

    describe('symlink and directory refusal parity', () => {
      describe('Given a mutual symlink loop', () => {
        for (const { name, invoke } of mutualLoopCalls) {
          it(`Then ${name} refuses PERMISSION_DENIED`, async (ctx) => {
            ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

            // Arrange
            const linkA = `${env.rootDir}/refusal-loop-a`;
            const linkB = `${env.rootDir}/refusal-loop-b`;
            await env.fs.symlink('refusal-loop-b', linkA);
            await env.fs.symlink('refusal-loop-a', linkB);

            // Act
            let caught: unknown;
            try {
              await invoke(env);
              expect.fail('expected PERMISSION_DENIED');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertPermissionDenied(caught);
          });
        }
      });

      describe('Given a directory', () => {
        for (const { name, invoke } of directoryReadCalls) {
          it(`Then ${name} refuses PERMISSION_DENIED`, async () => {
            // Arrange
            await env.fs.mkdir(`${env.rootDir}/refusal-dir`);

            // Act
            let caught: unknown;
            try {
              await invoke(env);
              expect.fail('expected PERMISSION_DENIED');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertPermissionDenied(caught);
          });
        }
      });

      describe('Given a missing path', () => {
        it('Then readdir refuses FILE_NOT_FOUND', async () => {
          // Act
          let caught: unknown;
          try {
            await env.fs.readdir(`${env.rootDir}/refusal-never-existed`);
            expect.fail('expected FILE_NOT_FOUND');
          } catch (err) {
            caught = err;
          }

          // Assert
          assertFileNotFound(caught);
        });
      });

      describe('Given a dangling symlink', () => {
        it('Then readdir refuses FILE_NOT_FOUND', async () => {
          // Arrange
          await env.fs.symlink('refusal-nope', `${env.rootDir}/refusal-readdir-dangling`);

          // Act
          let caught: unknown;
          try {
            await env.fs.readdir(`${env.rootDir}/refusal-readdir-dangling`);
            expect.fail('expected FILE_NOT_FOUND');
          } catch (err) {
            caught = err;
          }

          // Assert
          assertFileNotFound(caught);
        });
      });

      describe('Given a regular file named with a trailing slash', () => {
        for (const { name, invoke } of trailingSlashFileCalls) {
          it(`Then ${name} refuses NOT_A_DIRECTORY`, async (ctx) => {
            ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

            // Arrange
            await env.fs.write(`${env.rootDir}/refusal-file.bin`, new Uint8Array([1]));

            // Act
            let caught: unknown;
            try {
              await invoke(env, `${env.rootDir}/refusal-file.bin/`);
              expect.fail('expected NOT_A_DIRECTORY');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertNotADirectory(caught);
          });
        }

        for (const { name, invoke } of trailingSlashCreateCalls) {
          it(`Then ${name} refuses FILE_EXISTS`, async () => {
            // Arrange
            await env.fs.write(`${env.rootDir}/refusal-file.bin`, new Uint8Array([1]));

            // Act
            let caught: unknown;
            try {
              await invoke(env, `${env.rootDir}/refusal-file.bin/`);
              expect.fail('expected FILE_EXISTS');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertFileExists(caught);
          });
        }
      });

      for (const { label, segment } of fileSegments) {
        describe(`Given ${label} occupying an intermediate path segment`, () => {
          for (const { name, invoke } of beneathFileCalls) {
            it(`Then ${name} refuses NOT_A_DIRECTORY`, async (ctx) => {
              ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

              // Arrange
              await env.fs.write(`${env.rootDir}/refusal-file.bin`, new Uint8Array([1]));
              await env.fs.symlink('refusal-file.bin', `${env.rootDir}/refusal-file-link`);

              // Act
              let caught: unknown;
              try {
                await invoke(env, `${env.rootDir}/${segment}/x`);
                expect.fail('expected NOT_A_DIRECTORY');
              } catch (err) {
                caught = err;
              }

              // Assert
              assertNotADirectory(caught);
            });
          }
        });
      }

      describe('Given a dangling relative symlink as an intermediate path segment', () => {
        it('Then exists and lexists report a path beneath it absent', async (ctx) => {
          ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

          // Arrange
          await env.fs.symlink('dangling-component-target', `${env.rootDir}/${DANGLING_COMPONENT}`);
          const beneath = `${env.rootDir}/${DANGLING_COMPONENT}/entry`;

          // Act
          const result = [await env.fs.exists(beneath), await lexists(env.fs, beneath)];

          // Assert
          expect(result).toEqual([false, false]);
        });

        for (const { name, invoke } of beneathDanglingReadCalls) {
          it(`Then ${name} beneath it refuses FILE_NOT_FOUND`, async (ctx) => {
            ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

            // Arrange
            await env.fs.symlink(
              'dangling-component-target',
              `${env.rootDir}/${DANGLING_COMPONENT}`,
            );

            // Act
            let caught: unknown;
            try {
              await invoke(env, `${env.rootDir}/${DANGLING_COMPONENT}/entry`);
              expect.fail('expected FILE_NOT_FOUND');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertFileNotFound(caught);
          });
        }

        for (const { name, invoke } of createCalls) {
          it(`Then ${name} directly beneath it refuses and creates nothing at the link target`, async () => {
            // Arrange
            await env.fs.symlink(
              'dangling-component-target',
              `${env.rootDir}/${DANGLING_COMPONENT}`,
            );

            // Act
            let caught: unknown;
            try {
              await invoke(env, `${env.rootDir}/${DANGLING_COMPONENT}/entry`);
              expect.fail('expected a refusal');
            } catch (err) {
              caught = err;
            }

            // Assert — at this depth the code is adapter-dependent: the Node adapter's
            // `mkdir -p` of the dangling parent reports FILE_NOT_FOUND for every surface but
            // `mkdir`, where the memory adapter keeps NOT_A_DIRECTORY throughout.
            expect(caught).toBeInstanceOf(TsgitError);
            expect(['FILE_NOT_FOUND', 'NOT_A_DIRECTORY']).toContain(
              (caught as TsgitError).data.code,
            );
            expect(await env.fs.exists(`${env.rootDir}/${DANGLING_COMPONENT_TARGET}`)).toBe(false);
          });

          it(`Then ${name} two segments beneath it refuses NOT_A_DIRECTORY and creates nothing at the link target`, async (ctx) => {
            ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

            // Arrange
            await env.fs.symlink(
              'dangling-component-target',
              `${env.rootDir}/${DANGLING_COMPONENT}`,
            );

            // Act
            let caught: unknown;
            try {
              await invoke(env, `${env.rootDir}/${DANGLING_COMPONENT}/mid/entry`);
              expect.fail('expected NOT_A_DIRECTORY');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertNotADirectory(caught);
            expect(await env.fs.exists(`${env.rootDir}/${DANGLING_COMPONENT_TARGET}`)).toBe(false);
          });
        }
      });
    });

    describe('Given a file, a directory, a symlink to the file and a dangling symlink', () => {
      it('Then lexists reports each of them present and a missing sibling absent', async () => {
        // Arrange
        await env.fs.write(`${env.rootDir}/probe/file.bin`, new Uint8Array([1]));
        await env.fs.mkdir(`${env.rootDir}/probe/dir`);
        await env.fs.symlink('file.bin', `${env.rootDir}/probe/live-link`);
        await env.fs.symlink('missing-target', `${env.rootDir}/probe/dangling-link`);
        const names = ['file.bin', 'dir', 'live-link', 'dangling-link', 'missing'];

        // Act
        const result = await Promise.all(
          names.map((name) => lexists(env.fs, `${env.rootDir}/probe/${name}`)),
        );

        // Assert
        expect(result).toEqual([true, true, true, true, false]);
      });
    });

    describe('lstatIfReachable — the cause-blind miss probe', () => {
      describe('Given a path with no entry', () => {
        it('Then lstatIfReachable resolves undefined, where lstat refuses FILE_NOT_FOUND', async () => {
          // Arrange
          const path = `${env.rootDir}/reach-missing.bin`;

          // Act
          const result = await lstatIfReachable(env.fs, path);

          // Assert
          expect(result).toBeUndefined();
        });
      });

      for (const { label, segment } of fileSegments) {
        describe(`Given ${label} occupying an intermediate path segment`, () => {
          it('Then lstatIfReachable resolves undefined, where lstat refuses NOT_A_DIRECTORY', async (ctx) => {
            ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

            // Arrange
            await env.fs.write(`${env.rootDir}/refusal-file.bin`, new Uint8Array([1]));
            await env.fs.symlink('refusal-file.bin', `${env.rootDir}/refusal-file-link`);

            // Act
            const result = await lstatIfReachable(env.fs, `${env.rootDir}/${segment}/x`);

            // Assert
            expect(result).toBeUndefined();
          });
        });
      }

      describe('Given a present regular file, a dangling symlink and a directory', () => {
        it("Then lstatIfReachable equals lstat's no-follow view of each", async () => {
          // Arrange
          const file = `${env.rootDir}/reach-present.bin`;
          const link = `${env.rootDir}/reach-dangling`;
          const dir = `${env.rootDir}/reach-dir`;
          await env.fs.write(file, new Uint8Array([1, 2, 3]));
          await env.fs.symlink('reach-dangling-target', link);
          await env.fs.mkdir(dir);

          // Act
          const result = await Promise.all(
            [file, link, dir].map((p) => lstatIfReachable(env.fs, p)),
          );

          // Assert
          expect(result).toEqual(await Promise.all([file, link, dir].map((p) => env.fs.lstat(p))));
        });
      });

      describe('Given an ancestor directory whose search permission is revoked', () => {
        it('Then lstatIfReachable refuses PERMISSION_DENIED wherever lstat does', async (ctx) => {
          ctx.skip(process.platform === 'win32' || os.userInfo().uid === 0, POSIX_NON_ROOT_ONLY);

          // Arrange
          const dir = `${env.rootDir}/reach-locked`;
          const leaf = `${dir}/leaf.txt`;
          await env.fs.write(leaf, new Uint8Array([1]));
          await env.fs.chmod(dir, 0o000);

          try {
            let twinCaught: unknown;
            try {
              await env.fs.lstat(leaf);
            } catch (err) {
              twinCaught = err;
            }
            // An adapter that never enforces permission bits (the memory adapter) has nothing to prove.
            if (!isPermissionDeniedError(twinCaught)) {
              ctx.skip();
              return;
            }

            // Act
            let caught: unknown;
            try {
              await lstatIfReachable(env.fs, leaf);
              expect.fail('expected PERMISSION_DENIED');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertPermissionDenied(caught);
          } finally {
            await env.fs.chmod(dir, 0o755);
          }
        });
      });
    });

    describe('lstatReachableSync — the synchronous presence probe', () => {
      describe('Given a path with no entry', () => {
        it('Then lstatReachableSync answers false', async () => {
          // Arrange
          const path = `${env.rootDir}/sync-missing.bin`;

          // Act
          const result = await lstatReachableSync(env.fs, path);

          // Assert
          expect(result).toBe(syncProbeAnswer(env, false));
        });
      });

      describe('Given a regular file occupying an intermediate path segment', () => {
        it('Then lstatReachableSync answers false', async () => {
          // Arrange
          await env.fs.write(`${env.rootDir}/sync-file.bin`, new Uint8Array([1]));

          // Act
          const result = await lstatReachableSync(env.fs, `${env.rootDir}/sync-file.bin/x`);

          // Assert
          expect(result).toBe(syncProbeAnswer(env, false));
        });
      });

      describe('Given a present regular file, a dangling symlink and a directory', () => {
        it('Then lstatReachableSync answers true for each', async () => {
          // Arrange
          const file = `${env.rootDir}/sync-present.bin`;
          const link = `${env.rootDir}/sync-dangling`;
          const dir = `${env.rootDir}/sync-dir`;
          await env.fs.write(file, new Uint8Array([1, 2, 3]));
          await env.fs.symlink('sync-dangling-target', link);
          await env.fs.mkdir(dir);

          // Act
          await settleSyncProbe(env.fs, file);
          const result = [file, link, dir].map((p) => env.fs.lstatReachableSync?.(p));

          // Assert
          expect(result).toEqual(Array(3).fill(syncProbeAnswer(env, true)));
        });
      });
    });

    describe('tryLstat / tryReadUtf8 — non-throwing probes', () => {
      describe('Given a path with no entry', () => {
        it("Then tryLstat resolves undefined, matching lstat's FILE_NOT_FOUND", async () => {
          // Arrange
          const path = `${env.rootDir}/try-missing.bin`;

          // Act
          const result = await tryLstat(env.fs, path);

          // Assert
          expect(result).toBeUndefined();
        });

        it("Then tryReadUtf8 resolves undefined, matching readUtf8's FILE_NOT_FOUND", async () => {
          // Arrange
          const path = `${env.rootDir}/try-missing.txt`;

          // Act
          const result = await tryReadUtf8(env.fs, path);

          // Assert
          expect(result).toBeUndefined();
        });
      });

      describe('Given a present regular file', () => {
        it('Then tryLstat equals lstat', async () => {
          // Arrange
          const path = `${env.rootDir}/try-present.bin`;
          await env.fs.write(path, new Uint8Array([1, 2, 3]));

          // Act
          const [result, expected] = await Promise.all([
            tryLstat(env.fs, path),
            env.fs.lstat(path),
          ]);

          // Assert
          expect(result).toEqual(expected);
        });

        it('Then tryReadUtf8 equals readUtf8', async () => {
          // Arrange
          const path = `${env.rootDir}/try-present.txt`;
          await env.fs.writeUtf8(path, 'hello');

          // Act
          const [result, expected] = await Promise.all([
            tryReadUtf8(env.fs, path),
            env.fs.readUtf8(path),
          ]);

          // Assert
          expect(result).toBe(expected);
        });
      });

      describe('Given a dangling symlink', () => {
        it("Then tryLstat reports it present, matching lstat's no-follow view", async () => {
          // Arrange
          const link = `${env.rootDir}/try-dangling-lstat`;
          await env.fs.symlink('try-dangling-target', link);

          // Act
          const [result, expected] = await Promise.all([
            tryLstat(env.fs, link),
            env.fs.lstat(link),
          ]);

          // Assert
          expect(result).toEqual(expected);
        });

        it("Then tryReadUtf8 resolves undefined, matching readUtf8's FILE_NOT_FOUND on the followed leaf", async () => {
          // Arrange
          const link = `${env.rootDir}/try-dangling-read`;
          await env.fs.symlink('try-dangling-read-target', link);

          // Act
          const result = await tryReadUtf8(env.fs, link);

          // Assert
          expect(result).toBeUndefined();
        });
      });

      describe('Given a directory', () => {
        it('Then tryLstat equals lstat', async () => {
          // Arrange
          const dir = `${env.rootDir}/try-dir`;
          await env.fs.mkdir(dir);

          // Act
          const [result, expected] = await Promise.all([tryLstat(env.fs, dir), env.fs.lstat(dir)]);

          // Assert
          expect(result).toEqual(expected);
        });

        it('Then tryReadUtf8 refuses PERMISSION_DENIED, as readUtf8 does', async () => {
          // Arrange
          const dir = `${env.rootDir}/try-dir-read`;
          await env.fs.mkdir(dir);

          // Act
          let caught: unknown;
          try {
            await tryReadUtf8(env.fs, dir);
            expect.fail('expected PERMISSION_DENIED');
          } catch (err) {
            caught = err;
          }

          // Assert
          assertPermissionDenied(caught);
        });
      });

      describe('Given an ancestor directory whose search permission is revoked', () => {
        it('Then tryLstat refuses PERMISSION_DENIED wherever lstat does', async (ctx) => {
          ctx.skip(process.platform === 'win32' || os.userInfo().uid === 0, POSIX_NON_ROOT_ONLY);

          // Arrange
          const dir = `${env.rootDir}/try-locked-lstat`;
          const leaf = `${dir}/leaf.txt`;
          await env.fs.write(leaf, new Uint8Array([1]));
          await env.fs.chmod(dir, 0o000);

          try {
            let twinCaught: unknown;
            try {
              await env.fs.lstat(leaf);
            } catch (err) {
              twinCaught = err;
            }
            // The adapter under contract may not enforce OS permission bits at all — the memory
            // adapter's chmod validates the path but never restricts a later read — so a host or
            // adapter that never reaches a permission refusal here has nothing to prove.
            if (!isPermissionDeniedError(twinCaught)) {
              ctx.skip();
              return;
            }

            // Act
            let caught: unknown;
            try {
              await tryLstat(env.fs, leaf);
              expect.fail('expected PERMISSION_DENIED');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertPermissionDenied(caught);
          } finally {
            await env.fs.chmod(dir, 0o755);
          }
        });

        it('Then tryReadUtf8 refuses PERMISSION_DENIED wherever readUtf8 does', async (ctx) => {
          ctx.skip(process.platform === 'win32' || os.userInfo().uid === 0, POSIX_NON_ROOT_ONLY);

          // Arrange
          const dir = `${env.rootDir}/try-locked-read`;
          const leaf = `${dir}/leaf.txt`;
          await env.fs.writeUtf8(leaf, 'x');
          await env.fs.chmod(dir, 0o000);

          try {
            let twinCaught: unknown;
            try {
              await env.fs.readUtf8(leaf);
            } catch (err) {
              twinCaught = err;
            }
            if (!isPermissionDeniedError(twinCaught)) {
              ctx.skip();
              return;
            }

            // Act
            let caught: unknown;
            try {
              await tryReadUtf8(env.fs, leaf);
              expect.fail('expected PERMISSION_DENIED');
            } catch (err) {
              caught = err;
            }

            // Assert
            assertPermissionDenied(caught);
          } finally {
            await env.fs.chmod(dir, 0o755);
          }
        });
      });
    });

    describe.each([
      {
        label: 'two segments beneath a dangling symlink',
        blocked: `${DANGLING_COMPONENT}/mid/entry`,
      },
      { label: 'two segments beneath a regular file', blocked: 'rename-blocker.bin/mid/entry' },
    ])('Given a missing rename source and a destination $label', ({ blocked }) => {
      it('Then rename refuses NOT_A_DIRECTORY: the destination parent is refused before the source is looked up', async (ctx) => {
        ctx.skip(env.segmentRefusals !== 'pinned', SEGMENT_REFUSALS_UNPINNED);

        // Arrange
        await env.fs.symlink('dangling-component-target', `${env.rootDir}/${DANGLING_COMPONENT}`);
        await env.fs.write(`${env.rootDir}/rename-blocker.bin`, new Uint8Array([1]));

        // Act
        let caught: unknown;
        try {
          await env.fs.rename(`${env.rootDir}/rename-missing-source`, `${env.rootDir}/${blocked}`);
          expect.fail('expected NOT_A_DIRECTORY');
        } catch (err) {
          caught = err;
        }

        // Assert
        assertNotADirectory(caught);
      });
    });

    describe('Given a regular file and a directory', () => {
      it('Then chmod resolves on each', async () => {
        // Arrange
        await env.fs.write(`${env.rootDir}/mode/file.bin`, new Uint8Array([1]));
        await env.fs.mkdir(`${env.rootDir}/mode/dir`);

        // Act
        const result = await Promise.all([
          env.fs.chmod(`${env.rootDir}/mode/file.bin`, 0o755),
          env.fs.chmod(`${env.rootDir}/mode/dir`, 0o755),
        ]);

        // Assert
        expect(result).toEqual([undefined, undefined]);
      });
    });

    describe('Given a path with no entry', () => {
      it('Then chmod refuses FILE_NOT_FOUND', async () => {
        // Act
        let caught: unknown;
        try {
          await env.fs.chmod(`${env.rootDir}/mode-never-created.bin`, 0o755);
          expect.fail('expected FILE_NOT_FOUND');
        } catch (err) {
          caught = err;
        }

        // Assert
        assertFileNotFound(caught);
      });
    });

    describe.each([
      { label: 'a live symlink', target: 'mode-target.bin' },
      { label: 'a dangling symlink', target: 'mode-missing-target.bin' },
    ])('Given $label at the leaf', ({ target }) => {
      it('Then chmod refuses PERMISSION_DENIED rather than changing the target', async () => {
        // Arrange
        await env.fs.write(`${env.rootDir}/mode-target.bin`, new Uint8Array([1]));
        await env.fs.symlink(target, `${env.rootDir}/mode-link`);

        // Act
        let caught: unknown;
        try {
          await env.fs.chmod(`${env.rootDir}/mode-link`, 0o755);
          expect.fail('expected PERMISSION_DENIED');
        } catch (err) {
          caught = err;
        }

        // Assert
        assertPermissionDenied(caught);
      });
    });

    describe('Given a back-dated regular file', () => {
      describe('When utimeNow', () => {
        it('Then stat().mtimeMs advances past the back-dated value', async () => {
          // Arrange
          const path = `${env.rootDir}/touched.bin`;
          if (env.createBackdatedFile === undefined) throw new Error('no createBackdatedFile hook');
          await env.createBackdatedFile(path);
          const before = (await env.fs.stat(path)).mtimeMs;

          // Act
          await utimeNow(env.fs, path);

          // Assert
          expect((await env.fs.stat(path)).mtimeMs).toBeGreaterThan(before);
        });
      });
    });

    describe('Given a directory', () => {
      describe('When utimeNow', () => {
        it('Then it resolves', async () => {
          // Arrange
          await env.fs.mkdir(`${env.rootDir}/touched-dir`);

          // Act
          const result = await utimeNow(env.fs, `${env.rootDir}/touched-dir`);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a symlink at the leaf', () => {
      describe('When utimeNow', () => {
        it('Then it refuses PERMISSION_DENIED and leaves the target mtime unchanged', async () => {
          // Arrange
          const target = `${env.rootDir}/touched-target.bin`;
          if (env.createBackdatedFile === undefined) throw new Error('no createBackdatedFile hook');
          await env.createBackdatedFile(target);
          await env.fs.symlink(target, `${env.rootDir}/touched-link`);
          const before = (await env.fs.stat(target)).mtimeMs;

          // Act
          let caught: unknown;
          try {
            await utimeNow(env.fs, `${env.rootDir}/touched-link`);
            expect.fail('expected PERMISSION_DENIED');
          } catch (err) {
            caught = err;
          }

          // Assert
          assertPermissionDenied(caught);
          expect((await env.fs.stat(target)).mtimeMs).toBe(before);
        });
      });
    });

    describe('Given a path with no entry', () => {
      describe('When utimeNow', () => {
        it('Then it refuses FILE_NOT_FOUND', async () => {
          // Act
          let caught: unknown;
          try {
            await utimeNow(env.fs, `${env.rootDir}/touched-never-created.bin`);
            expect.fail('expected FILE_NOT_FOUND');
          } catch (err) {
            caught = err;
          }

          // Assert
          assertFileNotFound(caught);
        });
      });
    });

    describe('Given an in-root symlink whose target escapes every root', () => {
      describe('When reading through it', () => {
        it('Then it is followed when the adapter declares escape reads allowed (git parity)', async (ctx) => {
          const { symlinkReadEscape } = env;
          if (symlinkReadEscape === undefined || symlinkReadEscape.expected !== 'allowed') {
            ctx.skip();
            return;
          }

          // Arrange
          const link = await symlinkReadEscape.create();

          // Act
          const stat = await env.fs.stat(link);

          // Assert
          expect(stat.isFile).toBe(true);
        });

        it('Then it is refused when the adapter confines reads to its own addressing model', async (ctx) => {
          const { symlinkReadEscape } = env;
          if (symlinkReadEscape === undefined || symlinkReadEscape.expected !== 'refused') {
            ctx.skip();
            return;
          }

          // Arrange
          const link = await symlinkReadEscape.create();

          // Act
          let caught: unknown;
          try {
            await env.fs.stat(link);
          } catch (err) {
            caught = err;
          }

          // Assert
          assertPermissionDenied(caught);
        });
      });
    });
  });
}
