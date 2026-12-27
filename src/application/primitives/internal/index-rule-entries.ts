import { escapedPathOf, type IndexPath } from '../../../domain/git-index/index-path-key.js';

interface StagedEntry extends IndexPath {
  readonly flags: { readonly stage: 0 | 1 | 2 | 3 };
}

const MERGED_STAGE = 0;
const OURS_STAGE = 2;

/**
 * git's `read_blob_data_from_index` and its CRLF-in-index check read a path
 * from stage 0, else from stage 2 (ours) when the path is unmerged; the base
 * and theirs stages never take part.
 */
export const indexRuleEntries = <E extends StagedEntry>(entries: Iterable<E>): ReadonlyArray<E> => {
  const chosen = new Map<string, E>();
  for (const entry of entries) {
    const { stage } = entry.flags;
    const path = escapedPathOf(entry);
    const held = chosen.get(path);
    if (stage === MERGED_STAGE || (stage === OURS_STAGE && held?.flags.stage !== MERGED_STAGE)) {
      chosen.set(path, entry);
    }
  }
  return [...chosen.values()];
};
