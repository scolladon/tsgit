import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import type { Context } from '../../../ports/context.js';
import { withFilterProcessPool } from '../../primitives/internal/filter-process-pool.js';
import {
  acquireIndexLock,
  acquireOptionalIndexLock,
  type IndexLock,
  withRefreshedStat,
} from '../../primitives/internal/index-lock.js';
import { hasRacyTimestamp } from '../../primitives/internal/is-entry-stat-clean.js';
import { scanTrackedEntries, verifiedBy } from '../../primitives/internal/scan-tracked-entries.js';
import type { IsVerified } from '../../primitives/internal/smudge-racily-clean.js';
import { readIndex } from '../../primitives/read-index.js';
import { rejectUnmergedIndex } from './unmerged-index.js';

/** git's commit and stash refresh is `REFRESH_QUIET`: nothing reports per-entry progress. */
export const QUIET_SCAN = (): void => undefined;

export interface RefreshedIndex {
  /** The index with every stat-drifted, content-equal entry carrying its working file's stat. */
  readonly currentIndex: GitIndex;
  readonly refreshed: ReadonlyArray<IndexEntry>;
  /** The paths the scan found unchanged, so the commit's racy smudge does not re-read them. */
  readonly verified: IsVerified;
}

/** git's `refresh_index`: stat-only drift is refreshed, a content change or a flagged entry is left as read. */
export const refreshedIndex = async (ctx: Context, index: GitIndex): Promise<RefreshedIndex> => {
  const scan = await scanTrackedEntries(ctx, index, index.entries, QUIET_SCAN);
  return {
    currentIndex: { ...index, entries: [...withRefreshedStat(index, scan.refreshed)] },
    refreshed: scan.refreshed,
    verified: verifiedBy(scan),
  };
};

/**
 * git's `refresh_and_write_cache`: refreshes stage-0 stat drift, rewrites the index unconditionally,
 * and only then refuses an unmerged one — the refusal leaves the refreshed index on disk.
 */
export const refreshAndWriteIndex = (ctx: Context): Promise<void> =>
  withFilterProcessPool(ctx, async () => {
    const lock = await acquireIndexLock(ctx);
    try {
      const index = await readIndex(ctx);
      const { currentIndex, verified } = await refreshedIndex(ctx, index);
      await lock.commit(currentIndex.entries, 'update', { verified });
      rejectUnmergedIndex(index.entries);
    } finally {
      await lock.release();
    }
  });

/**
 * git's `repo_update_index_if_able`: write the refreshed stat data back when an entry drifted or
 * the index holds a racy entry; with no lock, write nothing.
 */
export const updateIndexIfAble = async (
  lock: IndexLock | undefined,
  index: GitIndex,
  refreshed: ReadonlyArray<IndexEntry>,
  verified: IsVerified,
): Promise<void> => {
  if (lock === undefined) return;
  const racy = index.indexMtime !== undefined && hasRacyTimestamp(index.entries, index.indexMtime);
  if (refreshed.length === 0 && !racy) return lock.release();
  await lock.commitRefresh(index, refreshed, verified);
};

/**
 * git's `read_and_refresh_cache` (`SKIP_IF_UNCHANGED`): write the refreshed index only when an
 * entry was refreshed; a held lock skips the write.
 */
export const refreshIndexIfChanged = (ctx: Context): Promise<void> =>
  withFilterProcessPool(ctx, async () => {
    const lock = await acquireOptionalIndexLock(ctx);
    if (lock === undefined) return;
    try {
      const index = await readIndex(ctx);
      await commitIfRefreshed(lock, index, await refreshedIndex(ctx, index));
    } finally {
      await lock.release();
    }
  });

/** The write half, shared with the merge snapshot, which already holds the lock and the scan. */
export const commitIfRefreshed = async (
  lock: IndexLock,
  index: GitIndex,
  scan: Pick<RefreshedIndex, 'refreshed' | 'verified'>,
): Promise<void> => {
  if (scan.refreshed.length === 0) return;
  await lock.commitRefresh(index, scan.refreshed, scan.verified);
};
