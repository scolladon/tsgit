/// <reference lib="dom" />
import { fileNotFound, permissionDenied, unsupportedOperation } from '../../domain/index.js';
import { rejectionName } from './rejection-name.js';

/** `FileSystemFileHandle.move`, which TypeScript's DOM library does not declare. */
interface MovableFileHandle extends FileSystemFileHandle {
  readonly move: (directory: FileSystemDirectoryHandle, name: string) => Promise<void>;
}

const NO_MOVE = 'the browser cannot move a file';
const TARGET_REFUSALS: ReadonlySet<string | undefined> = new Set([
  'InvalidModificationError',
  'NoModificationAllowedError',
]);

const canMove = (
  handle: FileSystemFileHandle & Partial<Pick<MovableFileHandle, 'move'>>,
): handle is MovableFileHandle => handle.move !== undefined;

/** `handle` as one that can be moved: asked before anything is created for its target. */
export const movable = (handle: FileSystemFileHandle): MovableFileHandle => {
  if (!canMove(handle)) throw unsupportedOperation('rename', NO_MOVE);
  return handle;
};

const isThere = (handle: FileSystemFileHandle): Promise<boolean> =>
  handle.getFile().then(
    () => true,
    (err: unknown) => rejectionName(err) !== 'NotFoundError',
  );

const moveRefusal = async (
  err: unknown,
  handle: FileSystemFileHandle,
  { src, dst }: { readonly src: string; readonly dst: string },
): Promise<unknown> => {
  const name = rejectionName(err);
  // One engine gives this name to a missing target directory too.
  if (name === 'NotFoundError') return fileNotFound((await isThere(handle)) ? dst : src);
  return TARGET_REFUSALS.has(name) ? permissionDenied(dst) : err;
};

export const moveFile = async (
  handle: MovableFileHandle,
  target: { readonly directory: FileSystemDirectoryHandle; readonly leaf: string },
  paths: { readonly src: string; readonly dst: string },
): Promise<void> => {
  try {
    await handle.move(target.directory, target.leaf);
  } catch (err) {
    throw await moveRefusal(err, handle, paths);
  }
};
