/// <reference lib="dom" />
import { rejectionName } from './rejection-name.js';

/** Ends with the new bytes in the sight of every page: one engine resolves a close before another
 *  page sees them, and a look at the file waits for that. Gives the file it saw. */
export const closeAndShow = async (
  handle: FileSystemFileHandle,
  writable: FileSystemWritableFileStream,
): Promise<File | undefined> => {
  await writable.close();
  try {
    return await handle.getFile();
  } catch (err) {
    // Removed since: nothing is left to show.
    if (rejectionName(err) === 'NotFoundError') return undefined;
    throw err;
  }
};
