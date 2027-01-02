/// <reference lib="dom" />
import {
  directoryNotEmpty,
  fileExists,
  fileNotFound,
  notADirectory,
  permissionDenied,
  TsgitError,
  unsupportedOperation,
} from '../../domain/index.js';
import { createLruCache, type LruCache } from '../../domain/storage/lru-cache.js';
import type {
  DirEntry,
  FileHandle,
  FileStat,
  FileSystem,
  WriteOptions,
} from '../../ports/file-system.js';
import { abortedOnFault } from './clean-up.js';
import { closeAndShow } from './close-and-show.js';
import { fillNewFile } from './fill-new-file.js';
import { movable, moveFile } from './move-file.js';
import { ownBytes } from './own-bytes.js';
import { isEngineRefusal, rejectionName } from './rejection-name.js';
import { whileNotRead, whileNotReplaced } from './replace-lock.js';
import { webLocksFor } from './web-locks.js';

export interface BrowserFileSystemOptions {
  readonly rootHandle: FileSystemDirectoryHandle;
}

const OPFS_FILE_MODE = 0o100644;
const OPFS_DIR_MODE = 0o040755;

// The `parentRealpathCache` shape in src/adapters/node/node-file-system.ts:
// bytes + entries capped, each entry charged its key length. Sized the same
// way — comfortably past the 256 loose-object fanout directories so a full
// history walk does not thrash the cache.
const DIRECTORY_HANDLE_CACHE_MAX_BYTES = 128 * 1024;
const DIRECTORY_HANDLE_CACHE_MAX_ENTRIES = 512;

type BlobRead =
  | { readonly complete: true; readonly bytes: Uint8Array }
  | { readonly complete: false; readonly cause: unknown };

interface Look {
  readonly file: File;
  readonly read: BlobRead;
}

export class BrowserFileSystem implements FileSystem {
  constructor(private readonly rootHandle: FileSystemDirectoryHandle) {}

  /**
   * Resolved `FileSystemDirectoryHandle` per parent path (the joined
   * segments `walkToParent` was asked to resolve), so a second read under
   * the same parent skips every `getDirectoryHandle` call the first paid.
   * `invalidateDirectoryHandleCache` walks the cache's own `keys()`, so it
   * only ever sees currently resident entries — nothing to reconcile against
   * silent byte/entry eviction.
   */
  private readonly directoryHandleCache: LruCache<FileSystemDirectoryHandle> = createLruCache(
    DIRECTORY_HANDLE_CACHE_MAX_BYTES,
    DIRECTORY_HANDLE_CACHE_MAX_ENTRIES,
  );

  async read(path: string): Promise<Uint8Array> {
    return this.readWhileItFails(webLocksFor('read'), path, wholeFile);
  }

  async readSlice(path: string, offset: number, length: number): Promise<Uint8Array> {
    if (offset < 0 || length < 0) throw permissionDenied(path);
    // Blob.slice is lazy — the browser reads only the requested range from the OPFS backing store.
    return this.readWhileItFails(webLocksFor('readSlice'), path, (file) =>
      file.slice(offset, offset + length),
    );
  }

  async readUtf8(path: string): Promise<string> {
    const bytes = await this.readWhileItFails(webLocksFor('readUtf8'), path, wholeFile);
    return new TextDecoder().decode(bytes);
  }

  // OPFS has no permission bits, so the creation mode is accepted and ignored.
  async write(path: string, data: Uint8Array, _options?: WriteOptions): Promise<FileStat> {
    const locks = webLocksFor('write');
    // All of it under the lock: the look-up makes the entry, which a removal could take before its
    // bytes, and a rename onto a file whose writable is open is refused.
    const shown = await this.whileLeafNotRead(locks, path, async () => {
      const handle = await this.resolveFileHandle(path, true);
      const writable = await handle.createWritable();
      return abortedOnFault(writable, path, async () => {
        await writable.write(ownBytes(data));
        return closeAndShow(handle, writable);
      });
    });
    return this.statOfWritten(path, shown);
  }

  async writeStream(
    path: string,
    source: AsyncIterable<Uint8Array>,
    _options?: WriteOptions,
  ): Promise<FileStat> {
    const locks = webLocksFor('writeStream');
    const handle = await this.resolveFileHandle(path, true);
    const writable = await handle.createWritable();
    const shown = await abortedOnFault(writable, path, async () => {
      // No lock yet: `source` may read a file of the same name, and would wait for this write.
      for await (const chunk of source) {
        await writable.write(ownBytes(chunk));
      }
      return this.whileLeafNotRead(locks, path, () => closeAndShow(handle, writable));
    });
    return this.statOfWritten(path, shown);
  }

  async writeExclusive(path: string, data: Uint8Array): Promise<void> {
    const locks = webLocksFor('writeExclusive');
    const segments = this.splitPath(path);
    if (segments.length === 0) throw permissionDenied(path);
    const dir = await this.walkToParent(segments, true, path);
    const leaf = leafSegment(segments, path);
    await whileNotRead(locks, [leaf], () => this.createFile(dir, leaf, path, data));
  }

  async writeUtf8(path: string, content: string): Promise<void> {
    await this.write(path, new TextEncoder().encode(content));
  }

  async append(path: string, data: Uint8Array): Promise<void> {
    const locks = webLocksFor('append');
    await this.whileLeafNotRead(locks, path, async () => {
      const handle = await this.resolveFileHandle(path, true);
      const existing = await handle.getFile();
      const writable = await handle.createWritable({ keepExistingData: true });
      await abortedOnFault(writable, path, async () => {
        await writable.write({ type: 'write', position: existing.size, data: ownBytes(data) });
        await closeAndShow(handle, writable);
      });
    });
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.resolveFileHandle(path, false);
      return true;
    } catch (err) {
      if (isFileNotFound(err)) {
        try {
          await this.resolveDirHandle(path, false);
          return true;
        } catch {
          return false;
        }
      }
      throw err;
    }
  }

  async stat(path: string): Promise<FileStat> {
    try {
      const file = await this.openFile(path);
      return buildFileStat(file.size, file.lastModified, true);
    } catch (err) {
      if (!isFileNotFound(err)) throw err;
      await this.resolveDirHandle(path, false);
      return buildFileStat(0, Date.now(), false);
    }
  }

  async lstat(path: string): Promise<FileStat> {
    // OPFS has no symlinks — same as stat.
    return this.stat(path);
  }

  // One parent walk and one leaf lookup, where `lstat` (this adapter's `stat`) walks twice and
  // raises two refusals for an absent path. The walk refuses as `lstat`'s does; at the leaf, every
  // rejection but a directory occupant reads as absent, as `lstat` reports each FILE_NOT_FOUND.
  async lexists(path: string): Promise<boolean> {
    const segments = this.splitPath(path);
    if (segments.length === 0) return true;
    const parent = await this.walkToParent(segments, false, path).catch((err: unknown) => {
      if (isFileNotFound(err)) return undefined;
      throw err;
    });
    if (parent === undefined) return false;
    return parent.getFileHandle(leafSegment(segments, path), { create: false }).then(
      () => true,
      (err: unknown) => isTypeMismatch(err),
    );
  }

  /** `tryLstat`'s twin of `lstat`: `undefined` exactly where `lstat` refuses FILE_NOT_FOUND. */
  async tryLstat(path: string): Promise<FileStat | undefined> {
    return orAbsentFileNotFound(() => this.lstat(path));
  }

  /** `tryReadUtf8`'s twin of `readUtf8`: `undefined` exactly where `readUtf8` refuses
   *  FILE_NOT_FOUND — on this adapter that includes a directory leaf, which `readUtf8`
   *  reports as absent rather than PERMISSION_DENIED (see `resolveFileHandle`). */
  async tryReadUtf8(path: string): Promise<string | undefined> {
    return orAbsentFileNotFound(() => this.readUtf8(path));
  }

  async readdir(path: string): Promise<ReadonlyArray<DirEntry>> {
    const handle = await this.resolveDirHandle(path, false);
    const entries: DirEntry[] = [];
    const iterable = handle as unknown as {
      entries(): AsyncIterable<[string, FileSystemHandle]>;
    };
    for await (const [name, child] of iterable.entries()) {
      entries.push({
        name,
        isFile: child.kind === 'file',
        isDirectory: child.kind === 'directory',
        isSymbolicLink: false,
      });
    }
    return entries;
  }

  async mkdir(path: string): Promise<void> {
    const segments = this.splitPath(path);
    if (segments.length === 0) return;
    const parent = await this.walkToParent(segments, true, path);
    await this.createLeafDirectory(parent, leafSegment(segments, path), path);
  }

  /** The parents map as every other walk does; a regular file holding the leaf itself is an
   *  occupant rather than a blocked segment, which the node adapter's `mkdir -p` reports as
   *  FILE_EXISTS. */
  private async createLeafDirectory(
    dir: FileSystemDirectoryHandle,
    leaf: string,
    path: string,
  ): Promise<void> {
    try {
      await dir.getDirectoryHandle(leaf, { create: true });
    } catch (err) {
      if (isTypeMismatch(err)) throw fileExists(path);
      throw fileNotFound(path);
    }
  }

  async rm(path: string): Promise<void> {
    const locks = webLocksFor('rm');
    const segments = this.splitPath(path);
    if (segments.length === 0) throw permissionDenied(path);
    const dir = await this.walkToParent(segments, false, path);
    const leaf = leafSegment(segments, path);
    await whileNotRead(locks, [leaf], () => this.removeLeaf(dir, leaf, path));
    this.invalidateDirectoryHandleCache(segments.join('/'));
  }

  private async removeLeaf(
    dir: FileSystemDirectoryHandle,
    leaf: string,
    path: string,
  ): Promise<void> {
    try {
      await dir.removeEntry(leaf);
    } catch (err) {
      if (isNotFoundRejection(err)) throw fileNotFound(path);
      throw isEngineRefusal(err) ? permissionDenied(path) : err;
    }
  }

  async rmdir(path: string): Promise<void> {
    const locks = webLocksFor('rmdir');
    const segments = this.splitPath(path);
    if (segments.length === 0) throw permissionDenied(path);
    const dir = await this.walkToParent(segments, false, path);
    const leaf = leafSegment(segments, path);
    await whileNotRead(locks, [leaf], () => this.removeDirectoryLeaf(dir, leaf, path));
    this.invalidateDirectoryHandleCache(segments.join('/'));
  }

  /** `removeEntry` also removes a file, so the entry's kind is checked first, under the same lock:
   *  another caller could put a file there in between. */
  private async removeDirectoryLeaf(
    dir: FileSystemDirectoryHandle,
    leaf: string,
    path: string,
  ): Promise<void> {
    await this.assertDirectoryEntry(dir, leaf, path);
    try {
      await dir.removeEntry(leaf);
    } catch (err) {
      throw isInvalidModification(err) ? directoryNotEmpty(path) : fileNotFound(path);
    }
  }

  private async assertDirectoryEntry(
    dir: FileSystemDirectoryHandle,
    leaf: string,
    path: string,
  ): Promise<void> {
    try {
      await dir.getDirectoryHandle(leaf);
    } catch (err) {
      if (isTypeMismatch(err)) throw notADirectory(path);
      throw fileNotFound(path);
    }
  }

  rename = async (src: string, dst: string): Promise<void> => {
    const locks = webLocksFor('rename');
    const handle = movable(await this.resolveFileHandle(src, false));
    const segments = this.splitPath(dst);
    const directory = await this.walkToParent(segments, true, dst);
    const leaf = leafSegment(segments, dst);
    if ((await occupantOf(directory, leaf)) === 'directory') throw permissionDenied(dst);
    const source = { handle, leaf: leafSegment(this.splitPath(src), src) };
    await moveFile(locks, source, { directory, leaf }, { src, dst });
  };

  atomicRename = async (src: string, dst: string): Promise<void> => {
    await this.rename(src, dst);
  };

  async readlink(_path: string): Promise<string> {
    throw unsupportedOperation('readlink', 'OPFS does not support symbolic links');
  }

  async symlink(_target: string, _path: string): Promise<void> {
    throw unsupportedOperation('symlink', 'OPFS does not support symbolic links');
  }

  async chmod(path: string, _mode: number): Promise<void> {
    // Containment check by resolving the path; OPFS has no permission model, so this is a no-op.
    try {
      await this.resolveFileHandle(path, false);
    } catch (err) {
      if (!isFileNotFound(err)) throw err;
      await this.resolveDirHandle(path, false);
    }
  }

  async rmRecursive(path: string): Promise<void> {
    const segments = this.splitPath(path);
    if (segments.length === 0) {
      // Removing the root itself is meaningless; OPFS does not expose root removal.
      throw permissionDenied(path);
    }
    const parent = await this.walkToParent(segments, false, path).catch((err: unknown) => {
      if (isFileNotFound(err)) return undefined;
      throw err;
    });
    if (parent !== undefined) {
      const leaf = leafSegment(segments, path);
      try {
        await parent.removeEntry(leaf, { recursive: true });
      } catch {
        // OPFS removeEntry throws NotFoundError if the entry is missing — idempotent contract.
      }
    }
    this.invalidateDirectoryHandleCache(segments.join('/'));
  }

  async openWithNoFollow(_path: string, _mode: 'read' | 'write'): Promise<FileHandle> {
    throw unsupportedOperation('openWithNoFollow', 'browser FS does not support O_NOFOLLOW');
  }

  homedir(): string {
    throw unsupportedOperation('homedir', 'browser adapter has no concept of a home directory');
  }

  xdgConfigHome(): string {
    throw unsupportedOperation('xdgConfigHome', 'browser adapter has no XDG config home');
  }

  systemConfigPath(): string {
    throw unsupportedOperation('systemConfigPath', 'browser adapter has no system config path');
  }

  private splitPath(path: string): string[] {
    const normalized = path.replace(/^\/+/, '');
    const segments = normalized.split('/').filter((s) => s !== '' && s !== '.');
    for (const segment of segments) {
      if (segment === '..') throw permissionDenied(path);
    }
    return segments;
  }

  private async resolveFileHandle(path: string, create: boolean): Promise<FileSystemFileHandle> {
    const segments = this.splitPath(path);
    if (segments.length === 0) throw fileNotFound(path);
    const dir = await this.walkToParent(segments, create, path);
    const leaf = leafSegment(segments, path);
    try {
      return await dir.getFileHandle(leaf, { create });
    } catch (err) {
      if (err instanceof TsgitError) throw err;
      // A directory at the leaf rejects with TypeMismatchError whether or not `create` is
      // set. Only the writing arm may report it as a refusal: stat/exists read
      // FILE_NOT_FOUND here as "not a file, try a directory handle" and fall back.
      if (create && isTypeMismatch(err)) throw permissionDenied(path);
      throw fileNotFound(path);
    }
  }

  private whileLeafNotRead<T>(
    locks: LockManager,
    path: string,
    change: () => Promise<T>,
  ): Promise<T> {
    return whileNotRead(locks, [leafSegment(this.splitPath(path), path)], change);
  }

  /** The stat of the version a write closed, not of one that came after it. An empty `File` may
   *  stand for a removed file, so that one is looked up again. */
  private async statOfWritten(path: string, shown: File | undefined): Promise<FileStat> {
    if (shown === undefined || shown.size === 0) return this.lstat(path);
    return buildFileStat(shown.size, shown.lastModified, true);
  }

  /** A file moved away or removed under its `File` may fail to read, so it is looked up
   *  again. Two failed reads in a row of one unchanged file are a fault of the file, and that fault
   *  goes out. */
  private async readWhileItFails(
    locks: LockManager,
    path: string,
    pick: (file: File) => Blob,
  ): Promise<Uint8Array> {
    const leaf = leafSegment(this.splitPath(path), path);
    let failed: File | undefined;
    while (true) {
      const { file, read } = await whileNotReplaced(locks, leaf, () =>
        this.lookAndRead(path, pick),
      );
      if (read.complete) return read.bytes;
      if (failed !== undefined && isSameVersion(failed, file)) throw read.cause;
      failed = file;
    }
  }

  private async lookAndRead(path: string, pick: (file: File) => Blob): Promise<Look> {
    const file = await this.openFile(path);
    return { file, read: await readWhole(pick(file)) };
  }

  /** One engine answers with an empty `File` for a file removed under the look, so an empty one
   *  is looked up twice. */
  private async openFile(path: string): Promise<File> {
    const file = await this.lookUpFile(path);
    return file.size === 0 ? this.lookUpFile(path) : file;
  }

  private async lookUpFile(path: string): Promise<File> {
    const handle = await this.resolveFileHandle(path, false);
    try {
      return await handle.getFile();
    } catch (err) {
      if (isNotFoundRejection(err)) throw fileNotFound(path);
      throw err;
    }
  }

  private async resolveDirHandle(
    path: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle> {
    const segments = this.splitPath(path);
    if (segments.length === 0) return this.rootHandle;
    const dir = await this.walkToParent(segments, create, path);
    const leaf = leafSegment(segments, path);
    try {
      return await dir.getDirectoryHandle(leaf, { create });
    } catch (err) {
      if (err instanceof TsgitError) throw err;
      // OPFS rejects a directory lookup of a file entry with TypeMismatchError: that entry is
      // present but not a directory, which Node's ENOTDIR and the memory adapter report alike.
      if (isTypeMismatch(err)) throw notADirectory(path);
      throw fileNotFound(path);
    }
  }

  private async walkToParent(
    segments: ReadonlyArray<string>,
    create: boolean,
    path: string,
  ): Promise<FileSystemDirectoryHandle> {
    const key = parentPathKey(segments);
    const cached = key === undefined ? undefined : this.directoryHandleCache.get(key);
    if (cached !== undefined) return cached;
    const dir = await this.walkSegments(segments, create, path);
    if (key !== undefined) this.cacheDirectoryHandle(key, dir);
    return dir;
  }

  private async walkSegments(
    segments: ReadonlyArray<string>,
    create: boolean,
    path: string,
  ): Promise<FileSystemDirectoryHandle> {
    let dir = this.rootHandle;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      if (segment === undefined) throw fileNotFound(segments.join('/'));
      try {
        dir = await dir.getDirectoryHandle(segment, { create });
      } catch (err) {
        if (err instanceof TsgitError) throw err;
        // A regular file where a directory is needed: present, but not a directory.
        if (isTypeMismatch(err)) throw notADirectory(path);
        throw fileNotFound(segments.join('/'));
      }
    }
    return dir;
  }

  private async createFile(
    dir: FileSystemDirectoryHandle,
    leaf: string,
    path: string,
    data: Uint8Array,
  ): Promise<void> {
    if ((await occupantOf(dir, leaf)) !== 'none') throw fileExists(path);
    const handle = await dir.getFileHandle(leaf, { create: true });
    await fillNewFile({ directory: dir, leaf, handle }, path, data);
  }

  private cacheDirectoryHandle(key: string, handle: FileSystemDirectoryHandle): void {
    this.directoryHandleCache.set(key, handle, key.length);
  }

  /** Drops every cached entry at `path` or nested under it (`path/...`) — a removed
   *  directory, and any deeper parent path this instance ever cached through it. */
  private invalidateDirectoryHandleCache(path: string): void {
    const prefix = `${path}/`;
    for (const key of this.directoryHandleCache.keys()) {
      if (key === path || key.startsWith(prefix)) this.directoryHandleCache.delete(key);
    }
  }
}

function leafSegment(segments: ReadonlyArray<string>, path: string): string {
  const leaf = segments[segments.length - 1];
  if (leaf === undefined) throw fileNotFound(path);
  return leaf;
}

async function occupantOf(
  directory: FileSystemDirectoryHandle,
  leaf: string,
): Promise<'file' | 'directory' | 'none'> {
  try {
    await directory.getFileHandle(leaf, { create: false });
    return 'file';
  } catch (err) {
    if (isTypeMismatch(err)) return 'directory';
    if (isNotFoundRejection(err)) return 'none';
    throw err;
  }
}

function isFileNotFound(err: unknown): boolean {
  return err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND';
}

/** The joined parent-path cache key `walkToParent` resolves to — `undefined` when there is
 *  nothing to walk (a root-level leaf), so the trivial case is never cached. */
function parentPathKey(segments: ReadonlyArray<string>): string | undefined {
  return segments.length > 1 ? segments.slice(0, -1).join('/') : undefined;
}

/** Runs `probe`, folding a FILE_NOT_FOUND `TsgitError` into `undefined`; every other rejection
 *  — including a non-`TsgitError` — propagates untouched. Shared by `tryLstat`/`tryReadUtf8`. */
async function orAbsentFileNotFound<T>(probe: () => Promise<T>): Promise<T | undefined> {
  try {
    return await probe();
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw err;
  }
}

function isTypeMismatch(err: unknown): boolean {
  return rejectionName(err) === 'TypeMismatchError';
}

function isInvalidModification(err: unknown): boolean {
  return rejectionName(err) === 'InvalidModificationError';
}

function isNotFoundRejection(err: unknown): boolean {
  return rejectionName(err) === 'NotFoundError';
}

/** One engine dates a file to the second, so two versions of one size within it look the same. */
function isSameVersion(a: File, b: File): boolean {
  return a.lastModified === b.lastModified && a.size === b.size;
}

function wholeFile(file: File): Blob {
  return file;
}

async function readWhole(blob: Blob): Promise<BlobRead> {
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length === blob.size) return { complete: true, bytes };
    // Not FILE_NOT_FOUND: callers read that code as "nothing there".
    return { complete: false, cause: new Error(`read ${bytes.length} bytes of ${blob.size}`) };
  } catch (cause) {
    return { complete: false, cause };
  }
}

function buildFileStat(size: number, timeMs: number, isFile: boolean): FileStat {
  return {
    ctimeMs: timeMs,
    mtimeMs: timeMs,
    dev: 0,
    ino: 0,
    mode: isFile ? OPFS_FILE_MODE : OPFS_DIR_MODE,
    uid: 0,
    gid: 0,
    size,
    isFile,
    isDirectory: !isFile,
    isSymbolicLink: false,
  };
}
