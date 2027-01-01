/// <reference lib="dom" />
import { ownBytes } from './own-bytes.js';
import { rejectionName } from './rejection-name.js';

/** A file the running call created, under its create lock. */
interface NewFile {
  readonly directory: FileSystemDirectoryHandle;
  readonly leaf: string;
  readonly handle: FileSystemFileHandle;
}

/** An open writable keeps its entry from being removed, so it is aborted first. */
const removeUnfinished = async (
  { directory, leaf }: NewFile,
  writable: FileSystemWritableFileStream | undefined,
): Promise<void> => {
  try {
    await writable?.abort();
  } finally {
    await directory.removeEntry(leaf);
  }
};

/** What the caller is told: the fault alone when the file is gone, else with what kept it. */
const faultAfterRemoval = async (
  fault: unknown,
  path: string,
  removal: Promise<void>,
): Promise<unknown> => {
  try {
    await removal;
  } catch (err) {
    if (rejectionName(err) === 'NotFoundError') return fault;
    return new AggregateError(
      [fault, err],
      `${path} could not be written, and its unfinished file could not be removed`,
    );
  }
  return fault;
};

/** Writes `data` into `file`, or removes it: an unfinished file left at the path would read as a
 *  finished one to the next call that finds it there. */
export const fillNewFile = async (file: NewFile, path: string, data: Uint8Array): Promise<void> => {
  let writable: FileSystemWritableFileStream | undefined;
  try {
    writable = await file.handle.createWritable();
    await writable.write(ownBytes(data));
    await writable.close();
  } catch (fault) {
    throw await faultAfterRemoval(fault, path, removeUnfinished(file, writable));
  }
};
