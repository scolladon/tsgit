import type { FileSystem } from '../../../ports/file-system.js';

/** Renames `from` over `to` through the platform's atomic replace where the adapter has one, else
 *  through its plain `rename`: both replace a file at `to`. Called on `fs`, for an adapter may
 *  read its receiver there. */
export const renameIntoPlace = async (fs: FileSystem, from: string, to: string): Promise<void> => {
  await (fs.atomicRename ?? fs.rename).call(fs, from, to);
};
