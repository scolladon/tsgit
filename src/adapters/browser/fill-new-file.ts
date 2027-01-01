/// <reference lib="dom" />
import { abortOf, type Failure, failureOf, faultAfterCleanUp } from './clean-up.js';
import { closeAndShow } from './close-and-show.js';
import { ownBytes } from './own-bytes.js';
import { rejectionName } from './rejection-name.js';

/** A file the running call created, under the lock of its name. */
interface NewFile {
  readonly directory: FileSystemDirectoryHandle;
  readonly leaf: string;
  readonly handle: FileSystemFileHandle;
}

/** What failed of it. An open writable keeps its entry from being removed, so it is aborted
 *  first. */
const removeUnfinished = async (
  { directory, leaf }: NewFile,
  writable: FileSystemWritableFileStream | undefined,
): Promise<ReadonlyArray<Failure>> => {
  const abort = await abortOf(writable);
  const removal = await failureOf(
    directory.removeEntry(leaf),
    'its unfinished file could not be removed',
  );
  const isGone = ({ cause }: Failure): boolean => rejectionName(cause) === 'NotFoundError';
  return [...abort, ...removal.filter((failure) => !isGone(failure))];
};

/** Writes `data` into `file`, or removes it: an unfinished file left at the path would read as a
 *  finished one to the next call that finds it there. */
export const fillNewFile = async (file: NewFile, path: string, data: Uint8Array): Promise<void> => {
  let writable: FileSystemWritableFileStream | undefined;
  try {
    writable = await file.handle.createWritable();
    await writable.write(ownBytes(data));
    await closeAndShow(file.handle, writable);
  } catch (fault) {
    throw faultAfterCleanUp(fault, path, await removeUnfinished(file, writable));
  }
};
