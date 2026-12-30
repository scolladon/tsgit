/** What git's `rm -n <path>` refuses, which `deinit` asks before it empties a submodule. */
import { TsgitError } from '../../../domain/error.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPathKey,
  keyOfPath,
} from '../../../domain/git-index/index-path-key.js';
import { isStageZero } from '../../../domain/git-index/stage-zero-rewrite.js';
import { FILE_MODE, type FilePath } from '../../../domain/objects/index.js';
import { compilePathspec } from '../../../domain/pathspec/index.js';
import { hasGlobSpecial } from '../../../domain/pathspec/wildcard.js';
import { submoduleHasModifications } from '../../../domain/submodule/error.js';
import type { Context } from '../../../ports/context.js';
import { lazily } from '../../primitives/internal/lazily.js';
import { loadSparseLookup } from '../../primitives/read-sparse-checkout.js';
import { groupByPath, guardRemoval } from '../rm.js';

/** The refusals of `git rm -n` that `deinit` reports as local modifications. */
const REMOVAL_REFUSALS: ReadonlySet<string> = new Set([
  'RM_STAGED_AND_LOCAL_CHANGES',
  'RM_STAGED_CHANGES',
  'RM_LOCAL_MODIFICATIONS',
  'GITMODULES_NOT_STAGED',
]);

const OUR_STAGE = 2;

/** git judges the merged entry, else our side of a conflict where that is a gitlink, and removes the others unasked. */
const isJudged = (entry: IndexEntry): boolean =>
  isStageZero(entry) || (entry.flags.stage === OUR_STAGE && entry.mode === FILE_MODE.GITLINK);

/** The entries `git rm` may name: it leaves those outside the sparse checkout alone. */
const removableEntries = async (
  ctx: Context,
  { entries }: GitIndex,
): Promise<ReadonlyMap<IndexPathKey, ReadonlyArray<IndexEntry>>> => {
  const matcher = await loadSparseLookup(ctx);
  const isInside = (entry: IndexEntry): boolean =>
    !entry.flags.skipWorktree && (matcher === undefined || matcher(escapedPathOf(entry)));
  return groupByPath(entries.filter(isInside));
};

/** The pathspec compiler strips one leading `!` as an exclusion: the pattern gets one to lose. */
const EXCLUSION_MARK = '!';

/** The entries `path` names when it is read as a pathspec. */
const entriesNamed = (
  removable: ReadonlyMap<IndexPathKey, ReadonlyArray<IndexEntry>>,
  path: FilePath,
): ReadonlyArray<IndexEntry> => {
  if (!hasGlobSpecial(path)) return removable.get(keyOfPath(path)) ?? [];
  const patterns = compilePathspec([`${EXCLUSION_MARK}${path}`]);
  const isNamed = ([first]: ReadonlyArray<IndexEntry>): boolean => {
    // Stryker disable next-line MethodExpression: equivalent — the list holds the one pattern compiled above, where `some` and `every` agree.
    return patterns.some(({ compiled }) => compiled.test(escapedPathOf(first as IndexEntry)));
  };
  return [...removable.values()].filter(isNamed).flat();
};

const wouldRefuseRemoval = (error: unknown): boolean =>
  error instanceof TsgitError && REMOVAL_REFUSALS.has(error.data.code);

/** Refuses a path that `git rm` would refuse to remove. */
export type RemovalCheck = (path: FilePath) => Promise<void>;

/** The check of one run: the index is gone through once, however many paths are asked about. */
export const createRemovalCheck = (
  ctx: Context,
  workDir: string,
  index: GitIndex,
): RemovalCheck => {
  const removable = lazily(() => removableEntries(ctx, index));
  return async (path) => {
    const named = entriesNamed(await removable(), path);
    if (named.length === 0) throw submoduleHasModifications(path);
    try {
      await guardRemoval(ctx, workDir, index, named.filter(isJudged), {});
    } catch (error) {
      if (!wouldRefuseRemoval(error)) throw error;
      throw submoduleHasModifications(path);
    }
  };
};
