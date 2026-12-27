/**
 * Injectable surfaces for the Node `fs` calls that `NodeFileSystem` needs:
 * the async `fs/promises` surface, and its synchronous twin for the
 * per-turn sync fast path. Production code uses `realFsOps` /
 * `realSyncFsOps`; tests inject a partial fake of either.
 *
 * Why this exists:
 * - `vi.mock('node:fs/promises')` is file-scoped and patches the module
 *  system. It dumps every test that "needs to mock fs" into one bucket
 *  (the previous `node-file-system-containment.test.ts` smell).
 * - Dependency injection at the adapter constructor makes the dependency
 *  explicit, scoped per-instance, and cross-platform by construction —
 *  tests don't depend on Vitest's mock machinery to swap the fs surface.
 * - Each interface is a `Pick` of the underlying module. Tests pass a fake
 *  object that satisfies the subset they exercise.
 *
 * It is also the one place that turns a path into bytes: a path holds an
 * escape for each byte that is not UTF-8, and Node would spell it U+FFFD.
 *
 * @internal — not re-exported from `src/adapters/node/index.ts`.
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { unsupportedOperation } from '../../domain/error.js';
import {
  decodeEscapingInvalid,
  encodeEscaped,
  hasEscapedBytes,
  REPLACEMENT_CHARACTER,
} from '../../domain/objects/encoding.js';

export type FsOperations = Pick<
  typeof fsPromises,
  | 'access'
  | 'appendFile'
  | 'chmod'
  | 'lstat'
  | 'lutimes'
  | 'mkdir'
  | 'open'
  | 'opendir'
  | 'readdir'
  | 'readFile'
  | 'readlink'
  | 'realpath'
  | 'rename'
  | 'rm'
  | 'rmdir'
  | 'stat'
  | 'symlink'
  | 'writeFile'
>;

/** Node decodes a name that is not UTF-8 to U+FFFD; a name may also hold a real one. */
export const mayHaveLostBytes = (text: string): boolean => text.includes(REPLACEMENT_CHARACTER);

type SystemPath = string | Buffer;

/** Its overloads are why the wrappers below cast: no single signature covers them. */
type Operation = (...args: never[]) => unknown;

/** The path the system call opens. Two spellings of one path would pass two containment checks. */
const systemPath = (path: string): SystemPath => {
  if (!hasEscapedBytes(path)) return path;
  const bytes = encodeEscaped(path);
  if (decodeEscapingInvalid(bytes) !== path) {
    throw unsupportedOperation('filesystem', 'the path is not the spelling of its bytes');
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

/** `operation`, its first argument given to the system by its bytes. */
export const takesSystemPathSync = <F extends Operation>(operation: F): F => {
  const call = operation as unknown as (path: SystemPath, ...rest: unknown[]) => unknown;
  return ((path: string, ...rest: unknown[]) => call(systemPath(path), ...rest)) as unknown as F;
};

/** The same for a promise: a refused path rejects, for a caller that handles only a rejection. */
export const takesSystemPath = <F extends Operation>(operation: F): F => {
  const call = operation as unknown as (path: SystemPath, ...rest: unknown[]) => Promise<unknown>;
  return ((path: string, ...rest: unknown[]) => {
    let named: SystemPath;
    try {
      named = systemPath(path);
    } catch (err) {
      return Promise.reject(err);
    }
    return call(named, ...rest);
  }) as unknown as F;
};

/** `takesSystemPath` for the two paths of a rename or a link; a link target is bytes to the system too. */
export const takesTwoSystemPaths = <F extends Operation>(operation: F): F => {
  const call = operation as unknown as (
    first: SystemPath,
    second: SystemPath,
    ...rest: unknown[]
  ) => Promise<unknown>;
  return (async (first: string, second: string, ...rest: unknown[]) =>
    call(systemPath(first), systemPath(second), ...rest)) as unknown as F;
};

/** A name or a path given as bytes, or as text by a runtime that ignores the encoding asked for. */
export const exactText = (answer: string | Buffer): string =>
  typeof answer === 'string' ? answer : decodeEscapingInvalid(answer);

/** `operation`, asked again as bytes when the path it answers may have lost one. */
export const answersExactlySync = <F extends Operation>(operation: F): F => {
  const ask = takesSystemPathSync(
    operation as unknown as (path: string, ...options: unknown[]) => string,
  );
  const askBytes = ask as unknown as (path: string, encoding: 'buffer') => string | Buffer;
  return ((path: string, ...options: unknown[]) => {
    const answer = ask(path, ...options);
    return mayHaveLostBytes(answer) ? exactText(askBytes(path, 'buffer')) : answer;
  }) as unknown as F;
};

/** The same for a promise. */
export const answersExactly = <F extends Operation>(operation: F): F => {
  const ask = takesSystemPath(
    operation as unknown as (path: string, ...options: unknown[]) => Promise<string>,
  );
  const askBytes = ask as unknown as (path: string, encoding: 'buffer') => Promise<string | Buffer>;
  return (async (path: string, ...options: unknown[]) => {
    const answer = await ask(path, ...options);
    return mayHaveLostBytes(answer) ? exactText(await askBytes(path, 'buffer')) : answer;
  }) as unknown as F;
};

/** Production FS operations: `node:fs/promises`, each path given and answered by its bytes. */
export const realFsOps: FsOperations = {
  access: takesSystemPath(fsPromises.access),
  appendFile: takesSystemPath(fsPromises.appendFile),
  chmod: takesSystemPath(fsPromises.chmod),
  lstat: takesSystemPath(fsPromises.lstat),
  lutimes: takesSystemPath(fsPromises.lutimes),
  mkdir: takesSystemPath(fsPromises.mkdir),
  open: takesSystemPath(fsPromises.open),
  opendir: takesSystemPath(fsPromises.opendir),
  readdir: takesSystemPath(fsPromises.readdir),
  readFile: takesSystemPath(fsPromises.readFile),
  readlink: answersExactly(fsPromises.readlink),
  realpath: answersExactly(fsPromises.realpath),
  rename: takesTwoSystemPaths(fsPromises.rename),
  rm: takesSystemPath(fsPromises.rm),
  rmdir: takesSystemPath(fsPromises.rmdir),
  stat: takesSystemPath(fsPromises.stat),
  symlink: takesTwoSystemPaths(fsPromises.symlink),
  writeFile: takesSystemPath(fsPromises.writeFile),
};

export type SyncFsOperations = Pick<
  typeof fs,
  | 'statSync'
  | 'lstatSync'
  | 'readlinkSync'
  | 'accessSync'
  | 'openSync'
  | 'fstatSync'
  | 'readSync'
  | 'closeSync'
> & {
  readonly realpathSync: { readonly native: typeof fs.realpathSync.native };
  /**
   * Async read on an already-open descriptor — the over-the-sync-gate
   * handoff's own read, so a large file's async completion reuses the sync
   * probe's `openSync`'d fd instead of paying a second `open`.
   */
  readonly readAsync: (
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) => Promise<number>;
};

/** Promisified `fs.read` on a raw descriptor — `fs/promises` has no fd-based read. */
const readAsync: SyncFsOperations['readAsync'] = (fd, buffer, offset, length, position) =>
  new Promise((resolve, reject) => {
    fs.read(fd, buffer, offset, length, position, (err, bytesRead) => {
      if (err) reject(err);
      else resolve(bytesRead);
    });
  });

/** Production sync FS operations: `node:fs`, each path given and answered by its bytes. */
export const realSyncFsOps: SyncFsOperations = {
  statSync: takesSystemPathSync(fs.statSync),
  lstatSync: takesSystemPathSync(fs.lstatSync),
  readlinkSync: answersExactlySync(fs.readlinkSync),
  accessSync: takesSystemPathSync(fs.accessSync),
  openSync: takesSystemPathSync(fs.openSync),
  fstatSync: fs.fstatSync,
  readSync: fs.readSync,
  closeSync: fs.closeSync,
  realpathSync: { native: answersExactlySync(fs.realpathSync.native) },
  readAsync,
};
