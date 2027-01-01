/// <reference lib="dom" />
import { fileNotFound, permissionDenied, unsupportedOperation } from '../../domain/index.js';
import { rejectionName } from './rejection-name.js';

/** `FileSystemFileHandle.move`, which TypeScript's DOM library does not declare. */
interface MovableFileHandle {
  readonly move?: (directory: FileSystemDirectoryHandle, name: string) => Promise<void>;
}

const NO_MOVE = 'the browser cannot move a file';
const TARGET_REFUSALS: ReadonlySet<string | undefined> = new Set([
  'InvalidModificationError',
  'NoModificationAllowedError',
]);

const moveRefusal = (err: unknown, src: string, dst: string): unknown => {
  const name = rejectionName(err);
  if (name === 'NotFoundError') return fileNotFound(src);
  return TARGET_REFUSALS.has(name) ? permissionDenied(dst) : err;
};

export const moveFile = async (
  handle: FileSystemFileHandle & MovableFileHandle,
  target: { readonly directory: FileSystemDirectoryHandle; readonly leaf: string },
  paths: { readonly src: string; readonly dst: string },
): Promise<void> => {
  if (handle.move === undefined) throw unsupportedOperation('rename', NO_MOVE);
  try {
    await handle.move(target.directory, target.leaf);
  } catch (err) {
    throw moveRefusal(err, paths.src, paths.dst);
  }
};
