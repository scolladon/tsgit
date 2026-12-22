import { comparePaths } from '../../../domain/diff/index.js';
import type { GitIndex } from '../../../domain/git-index/index.js';
import { cheatsUptodate, type IndexEntry } from '../../../domain/git-index/index-entry.js';
import {
  escapedPathOf,
  type IndexPath,
  type IndexPathKey,
  indexPathKey,
  isLossy,
} from '../../../domain/git-index/index-path-key.js';
import type { StatCheck } from '../../../domain/git-index/stat-check.js';
import {
  type ExecutableBitTrust,
  FILE_MODE,
  type FileMode,
} from '../../../domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import type { FileStat } from '../../../ports/file-system.js';
import { racyContentMatcher } from '../compare-working-tree-entry.js';
import { readExecutableBitTrust } from '../read-executable-bit-trust.js';
import { readStatCheck } from '../read-stat-check.js';
import { boundedMapFor } from './concurrency.js';
import {
  type IndexMtime,
  lstatBeyondLink,
  matchesCachedStat,
  type RacyContentCheck,
  UNREACHABLE,
} from './is-entry-stat-clean.js';
import { joinPath } from './join-working-tree-path.js';
import { lazily } from './lazily.js';
import { isHiddenByPatterns } from './sparse-entry-kinds.js';

/** Target side of the comparison: what git's `same()` reads. */
export interface TargetLeaf extends IndexPath {
  readonly id: ObjectId;
  readonly mode: FileMode;
}

const unmergedKeysOf = (index: GitIndex): ReadonlySet<IndexPathKey> =>
  new Set(index.entries.filter((e) => e.flags.stage > 0).map(indexPathKey));

const targetKeyedOf = (target: ReadonlyArray<TargetLeaf>): ReadonlyMap<IndexPathKey, TargetLeaf> =>
  new Map(target.map((leaf) => [indexPathKey(leaf), leaf]));

const isVerifiable = (entry: IndexEntry): boolean =>
  entry.mode !== FILE_MODE.GITLINK && !isLossy(entry);

const isReplacedBy = (entry: IndexEntry, leaf: TargetLeaf | undefined): boolean =>
  leaf === undefined || leaf.id !== entry.id || leaf.mode !== entry.mode;

/** The flagged stage-0 entries a target replaces or removes: the ones git re-checks with an lstat. */
export const uptodateCandidates = (
  index: GitIndex,
  target: ReadonlyArray<TargetLeaf>,
  sparse: SparseMatcher | undefined,
): ReadonlyArray<IndexEntry> => {
  if (!index.entries.some(cheatsUptodate)) return [];
  const unmerged = unmergedKeysOf(index);
  const targetByKey = targetKeyedOf(target);
  return index.entries.filter(
    (entry) =>
      cheatsUptodate(entry) &&
      !unmerged.has(indexPathKey(entry)) &&
      isVerifiable(entry) &&
      isReplacedBy(entry, targetByKey.get(indexPathKey(entry))) &&
      !isHiddenByPatterns(entry, sparse),
  );
};

/** What one judgement shares across its candidates. */
interface Judgement {
  readonly ctx: Context;
  readonly executableBit: () => Promise<ExecutableBitTrust>;
  readonly statCheck: () => Promise<StatCheck>;
  readonly racy: RacyContentCheck;
  readonly indexMtime: IndexMtime | undefined;
}

const judgementOf = (ctx: Context, indexMtime: IndexMtime | undefined): Judgement => ({
  ctx,
  executableBit: lazily(() => readExecutableBitTrust(ctx)),
  statCheck: lazily(() => readStatCheck(ctx)),
  racy: racyContentMatcher(ctx),
  indexMtime,
});

const isNotUptodate = async (
  { executableBit, statCheck, racy, indexMtime }: Judgement,
  entry: IndexEntry,
  absPath: string,
  stat: FileStat,
): Promise<boolean> => {
  const cached = {
    entry,
    indexMtime,
    executableBit: await executableBit(),
    statCheck: await statCheck(),
  };
  return !(await matchesCachedStat(cached, absPath, stat, racy));
};

/** git's verify_uptodate for one present file: its cached stat settles it; a racy entry, its content. */
export const createUptodateJudge = (
  ctx: Context,
  indexMtime: IndexMtime | undefined,
): ((entry: IndexEntry, absPath: string, stat: FileStat) => Promise<boolean>) => {
  const judgement = judgementOf(ctx, indexMtime);
  return (entry, absPath, stat) => isNotUptodate(judgement, entry, absPath, stat);
};

const offendsUptodate = async (
  judgement: Judgement,
  entry: IndexEntry,
  absPath: string,
): Promise<boolean> => {
  const stat = await lstatBeyondLink(judgement.ctx, absPath);
  // git's verify_uptodate: ENOENT is up to date, ENOTDIR is not.
  if (stat === undefined) return false;
  if (stat === UNREACHABLE) return true;
  return isNotUptodate(judgement, entry, absPath, stat);
};

/** The candidates whose file no longer matches the index, as git's `ie_match_stat` ignoring the flags. */
export const notUptodatePaths = async (
  ctx: Context,
  workdir: string,
  candidates: ReadonlyArray<IndexEntry>,
  indexMtime: IndexMtime | undefined,
): Promise<ReadonlyArray<FilePath>> => {
  const judgement = judgementOf(ctx, indexMtime);
  const offends = await boundedMapFor(ctx, 'ioBound', candidates, (entry) =>
    offendsUptodate(judgement, entry, joinPath(workdir, escapedPathOf(entry))),
  );
  return candidates
    .filter((_, i) => offends[i])
    .map(escapedPathOf)
    .sort(comparePaths);
};
