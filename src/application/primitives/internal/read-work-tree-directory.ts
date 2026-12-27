import { hasEscapedBytes, lossyView } from '../../../domain/objects/encoding.js';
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

export interface RemovalListing {
  /** The entries an index entry, a removed path or an ignore rule can be paired with. */
  readonly entries: ReadonlyArray<DirEntry>;
  /** The entries whose name is not UTF-8, spelled exactly. */
  readonly raw: ReadonlyArray<DirEntry>;
}

/**
 * The listing a removal nobody forced is judged on. Index paths and ignore rules hold the decoded
 * view, which another file can really have, so nothing proves a `raw` entry tracked or ignored:
 * it is content to keep.
 */
export const readDirectoryForRemoval = async (
  fs: FileSystem,
  directory: string,
): Promise<RemovalListing> => {
  const listed = await fs.readdir(directory);
  return {
    entries: listed.filter(({ name }) => !hasEscapedBytes(name)),
    raw: listed.filter(({ name }) => hasEscapedBytes(name)),
  };
};
