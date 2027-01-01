/// <reference lib="dom" />
import { closeAndShow } from './close-and-show.js';
import { ownBytes } from './own-bytes.js';
import { rejectionName } from './rejection-name.js';

/** A file the running call created, under the lock of its name. */
interface NewFile {
  readonly directory: FileSystemDirectoryHandle;
  readonly leaf: string;
  readonly handle: FileSystemFileHandle;
}

/** One step of a clean-up that did not succeed. */
interface Failure {
  readonly cause: unknown;
  readonly told: string;
}

const failureOf = (
  step: Promise<void> | undefined,
  told: string,
): Promise<ReadonlyArray<Failure>> =>
  Promise.resolve(step).then(
    () => [],
    (cause: unknown) => [{ cause, told }],
  );

/** What failed of it. An open writable keeps its entry from being removed, so it is aborted
 *  first. */
const removeUnfinished = async (
  { directory, leaf }: NewFile,
  writable: FileSystemWritableFileStream | undefined,
): Promise<ReadonlyArray<Failure>> => {
  const abort = await failureOf(writable?.abort(), 'its writable could not be aborted');
  const removal = await failureOf(
    directory.removeEntry(leaf),
    'its unfinished file could not be removed',
  );
  const isGone = ({ cause }: Failure): boolean => rejectionName(cause) === 'NotFoundError';
  return [...abort, ...removal.filter((failure) => !isGone(failure))];
};

/** What the caller is told: the fault alone when the clean-up succeeded, else each rejection with
 *  the step it stopped. */
const faultAfterCleanUp = (
  fault: unknown,
  path: string,
  failures: ReadonlyArray<Failure>,
): unknown => {
  if (failures.length === 0) return fault;
  return new AggregateError(
    [fault, ...failures.map(({ cause }) => cause)],
    [`${path} could not be written`, ...failures.map(({ told }) => told)].join(', and '),
  );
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
