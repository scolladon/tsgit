import { lossyView } from '../../../domain/objects/encoding.js';
import type { DirEntry, FileSystem } from '../../../ports/file-system.js';

/** A listing whose names become repository paths: a byte that is not UTF-8 reads as U+FFFD there. */
export const readWorkTreeDirectory = async (
  fs: FileSystem,
  directory: string,
): Promise<ReadonlyArray<DirEntry>> =>
  (await fs.readdir(directory)).map((entry) => {
    const name = lossyView(entry.name);
    return name === entry.name ? entry : { ...entry, name };
  });
