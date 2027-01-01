import { TsgitError } from '../../../domain/error.js';
import { errorDataCode } from '../../../domain/error-data-code.js';
import { decodeEscapingInvalid, REPLACEMENT_CHARACTER } from '../../../domain/objects/encoding.js';
import type { FileHandle, FileStat, FileSystem } from '../../../ports/file-system.js';

async function lstatFallback(fs: FileSystem, path: string): Promise<FileStat | undefined> {
  try {
    return await fs.lstat(path);
  } catch (err) {
    if (errorDataCode(err) === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
}

/**
 * `lstat`, answered without a refusal where the path is absent. Uses
 * `fs.tryLstat` when the adapter provides it (invoked on `fs` so the method
 * reads its own receiver); otherwise falls back to `lstat` and folds
 * `FILE_NOT_FOUND` (classified structurally via `errorDataCode`, never
 * `instanceof`) into `undefined`. Every other refusal still rejects.
 */
export const lstatIfPresent = async (
  fs: FileSystem,
  path: string,
): Promise<FileStat | undefined> => {
  if (fs.tryLstat === undefined) return lstatFallback(fs, path);
  return fs.tryLstat(path);
};

async function lstatIfReachableFallback(
  fs: FileSystem,
  path: string,
): Promise<FileStat | undefined> {
  try {
    return await lstatIfPresent(fs, path);
  } catch (err) {
    if (isAbsent(err)) return undefined;
    throw err;
  }
}

/**
 * `lstat`, answered without a refusal wherever nothing is reachable at
 * `path` — absent, or beneath a regular file — without telling which. Uses
 * `fs.lstatIfReachable` when the adapter provides it; otherwise folds
 * {@link lstatIfPresent}'s NOT_A_DIRECTORY too. Every other refusal still rejects.
 */
export const lstatIfReachable = async (
  fs: FileSystem,
  path: string,
): Promise<FileStat | undefined> => {
  if (fs.lstatIfReachable === undefined) return lstatIfReachableFallback(fs, path);
  return fs.lstatIfReachable(path);
};

async function readUtf8Fallback(fs: FileSystem, path: string): Promise<string | undefined> {
  try {
    return await fs.readUtf8(path);
  } catch (err) {
    if (errorDataCode(err) === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
}

/**
 * `readUtf8`'s twin of {@link lstatIfPresent}: answered without a refusal
 * where the path is absent, via `fs.tryReadUtf8` when present, otherwise the
 * same `errorDataCode`-classified `readUtf8` fallback.
 */
export const readUtf8IfPresent = async (
  fs: FileSystem,
  path: string,
): Promise<string | undefined> => {
  if (fs.tryReadUtf8 === undefined) return readUtf8Fallback(fs, path);
  // Returned without `await`, a refusal has no handler for one tick, and Workers reports it as unhandled.
  return await fs.tryReadUtf8(path);
};

/** `text` with each byte outside UTF-8 as its escape. The bytes are read again only for a text that
 *  holds U+FFFD, the one character a lossy read leaves behind. */
const withEscapes = async (fs: FileSystem, path: string, text: string): Promise<string> =>
  text.includes(REPLACEMENT_CHARACTER) ? decodeEscapingInvalid(await fs.read(path)) : text;

/** `readUtf8`, keeping a byte outside UTF-8 as its escape. */
export const readEscapedUtf8 = async (fs: FileSystem, path: string): Promise<string> =>
  withEscapes(fs, path, await fs.readUtf8(path));

/** {@link readUtf8IfPresent}, keeping a byte outside UTF-8 as its escape. */
export const readEscapedUtf8IfPresent = async (
  fs: FileSystem,
  path: string,
): Promise<string | undefined> => {
  const text = await readUtf8IfPresent(fs, path);
  return text === undefined ? undefined : withEscapes(fs, path, text);
};

/**
 * Discriminates "this adapter cannot open persistent handles" (the browser adapter's
 * openWithNoFollow refusal) from errno-mapped faults that share the same code — mapErrno folds
 * unrecognised errnos (EMFILE, EIO, …) into UNSUPPORTED_OPERATION with operation 'filesystem',
 * and those must surface, not silently reroute a read through its fallback.
 */
export const isUnsupportedOperation = (error: unknown): boolean =>
  error instanceof TsgitError &&
  error.data.code === 'UNSUPPORTED_OPERATION' &&
  error.data.operation === 'openWithNoFollow';

const openedWithNoFollow = async (
  fs: FileSystem,
  path: string,
): Promise<FileHandle | undefined> => {
  try {
    return await fs.openWithNoFollow(path, 'read');
  } catch (error) {
    if (isUnsupportedOperation(error)) return undefined;
    throw error;
  }
};

/**
 * `read` of the file itself: a link put at `path` since it was looked at is refused, its target
 * unread. An adapter that cannot open a file so has no links to follow, and reads it plainly.
 */
export const readWithNoFollow = async (fs: FileSystem, path: string): Promise<Uint8Array> => {
  const handle = await openedWithNoFollow(fs, path);
  if (handle === undefined) return fs.read(path);
  try {
    const bytes = new Uint8Array((await handle.stat()).size);
    return bytes.subarray(0, await handle.read(bytes, 0, bytes.length, 0));
  } finally {
    await handle.close();
  }
};

/** A missing file, or a missing directory on its path: nothing there to remove, list or stat. */
export const isAbsent = (error: unknown): boolean => {
  const code = errorDataCode(error);
  return code === 'FILE_NOT_FOUND' || code === 'NOT_A_DIRECTORY';
};

/** The file system refused the path, or a component of it, as too long. */
export const isPathTooLong = (error: unknown): boolean => errorDataCode(error) === 'PATH_TOO_LONG';

/** The file system refused to examine the path, or a directory on it. */
export const isPermissionDenied = (error: unknown): boolean =>
  errorDataCode(error) === 'PERMISSION_DENIED';

/** `rm`, answered without a refusal where the path is {@link isAbsent absent}. */
export async function removeIfPresent(fs: FileSystem, path: string): Promise<void> {
  try {
    await fs.rm(path);
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
}
