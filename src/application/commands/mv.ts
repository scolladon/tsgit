/**
 * `mv` porcelain — rename/move tracked paths in the index and working tree,
 * faithful to `git mv`. The resulting index + tree read back (via
 * `git ls-files --stage` / `git write-tree`) match canonical git; raw index
 * bytes differ only by per-host stat-cache fields.
 *
 * @writes
 *   surface: mv
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 */
import { TsgitError } from '../../domain/error.js';
import {
  entriesAtLeadingDirectories,
  entriesBeneath,
} from '../../domain/git-index/directory-file-conflict.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import { withPath } from '../../domain/git-index/index-entry.js';
import type { IndexPathKey } from '../../domain/git-index/index-path-key.js';
import { indexPathKey, keyOfPath } from '../../domain/git-index/index-path-key.js';
import { type IndexPathRules, NO_PARSER_OFFSET } from '../../domain/git-index/path-validator.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../domain/git-index/stage-zero-rewrite.js';
import { FILE_MODE } from '../../domain/objects/file-mode.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import type { Context } from '../../ports/context.js';
import {
  type ComparisonScope,
  compareAndRefresh,
  scopeOf,
} from '../primitives/compare-working-tree-entry.js';
import type { IndexLock } from '../primitives/internal/index-lock.js';
import { indexPathRulesOf } from '../primitives/internal/index-path-rules.js';
import { lazily } from '../primitives/internal/lazily.js';
import { buildCheckinAttributeProvider } from '../primitives/internal/read-gitattributes.js';
import { createLeadingPathScanner } from '../primitives/internal/symlinked-leading-path.js';
import { readExecutableBitTrust } from '../primitives/read-executable-bit-trust.js';
import { readIndex } from '../primitives/read-index.js';
import { readStatCheck } from '../primitives/read-stat-check.js';
import { GITMODULES_FILE, stagedGitmodules } from './internal/gitmodules-file.js';
import { acquireIndexLock } from './internal/index-update.js';
import {
  assertParentDirectory,
  classifySource,
  lstatOrUndefined,
  type MoveIndex,
  namedSources,
  type Plan,
  type PlanItem,
  parseRequest,
  planUnderLock,
  repath,
} from './internal/mv-plan.js';
import { assertOperationalRepository, requireWorkTree } from './internal/repo-state.js';
import { createSubmoduleMover, type SubmoduleMover } from './internal/submodule-move.js';
import { discardDirectory, renameInWorkingTree } from './internal/working-tree.js';

export interface MvOptions {
  /** Overwrite a file or a link at the destination, never a directory (a file source only). `-f`. */
  readonly force?: boolean;
  /** Validate and report the plan without touching index or working tree. `-n`. */
  readonly dryRun?: boolean;
  /** Skip refused (source → target) pairs instead of aborting the whole call. `-k`. */
  readonly skipErrors?: boolean;
}

export interface MvMove {
  readonly from: FilePath;
  readonly to: FilePath;
}

/**
 * Per-source refusals that `skipErrors` collects rather than throwing. Every reason
 * but `rename-failed` is decided while planning; `rename-failed` is collected at execution.
 */
export type MvSkipReason =
  | 'source-not-tracked'
  | 'source-directory-empty'
  | 'bad-source'
  | 'destination-exists'
  | 'into-self'
  | 'destination-beyond-symlink'
  | 'conflicted'
  | 'destination-directory-missing'
  | 'multiple-sources-same-target'
  | 'rename-failed'; // the working-tree rename was refused

export interface MvSkipped {
  readonly source: FilePath;
  readonly reason: MvSkipReason;
}

export interface MvResult {
  readonly moved: ReadonlyArray<MvMove>;
  readonly skipped: ReadonlyArray<MvSkipped>;
}

/**
 * Move/rename tracked paths in the index and the working tree, faithful to
 * `git mv`. Every (source → target) pair is checked before anything moves, and a
 * refusal met there moves nothing. A later step can still refuse: a rename, the
 * missing parent of a directory or a submodule, `.gitmodules`, a `.git` file or
 * the config of a submodule. The call then stops there and undoes nothing: what
 * was renamed or written stays, and the index is not written. `skipErrors` skips
 * a refused pair instead, but not a refusal over the files of a submodule. Blob
 * ids and modes are copied from the source's index entry — the working file is
 * renamed as-is, never re-hashed.
 */
export const mv = async (
  ctx: Context,
  sources: ReadonlyArray<string>,
  destination: string,
  opts: MvOptions = {},
): Promise<MvResult> => {
  await assertOperationalRepository(ctx);
  requireWorkTree(ctx, 'mv');
  const named = namedSources(sources);
  const lock = await acquireIndexLock(ctx);
  try {
    const index = await readIndexForMove(ctx);
    const request = parseRequest(ctx, named, destination);
    const plan = await planUnderLock(ctx, index, request, opts);
    if (opts.dryRun === true) return { moved: plannedMoves(plan.planned), skipped: plan.skipped };
    return await executePlan(ctx, lock, index, plan, opts);
  } finally {
    await lock.release();
  }
};

interface IndexMove {
  readonly from: StageZeroEntry;
  readonly to: StageZeroEntry;
}

interface RepathedItem {
  readonly item: PlanItem;
  readonly moves: ReadonlyArray<IndexMove>;
}

interface ExecutedItem extends RepathedItem {
  readonly outcome: 'renamed' | 'skipped';
}

// Every target is validated before the first rename, so a refused path moves nothing.
const executePlan = async (
  ctx: Context,
  lock: IndexLock,
  index: IndexAsRead,
  { planned, skipped }: Plan,
  opts: MvOptions,
): Promise<MvResult> => {
  const pathRules = indexPathRulesOf(ctx);
  const repathed = planned.map((item) => repathItem(pathRules, item));
  const mover = createSubmoduleMover(ctx, {
    // Stryker disable next-line StringLiteral: equivalent — the name only reaches the refusal of a bare repository, which `mv` threw on the same context before it took the lock.
    workDir: requireWorkTree(ctx, 'mv'),
    entries: index.read,
  });
  const executed = await renameEach(ctx, repathed, mover, opts);
  await followDirectories(mover, executed);
  await writeMovedIndex(ctx, lock, index, executed, mover);
  return {
    moved: plannedMoves(executed.filter(movesIndex).map(({ item }) => item)),
    skipped: [...skipped, ...renameSkipsOf(executed)],
  };
};

const writeMovedIndex = async (
  ctx: Context,
  lock: IndexLock,
  index: IndexAsRead,
  executed: ReadonlyArray<ExecutedItem>,
  mover: SubmoduleMover,
): Promise<void> => {
  const moves = executed.filter(movesIndex).flatMap((item) => item.moves);
  applyToIndex(index.byPath, moves);
  const upToDate = await refreshMoved(ctx, index, moves);
  await removeAbandonedSources(ctx, index, executed);
  await stageEditedGitmodules(ctx, index.byPath, mover);
  // git's `SKIP_IF_UNCHANGED`: the index is written only when an entry moved.
  if (moves.length > 0) await commitMoved(lock, index, upToDate);
};

const commitMoved = (
  lock: IndexLock,
  { read, byPath }: IndexAsRead,
  upToDate: ReadonlySet<FilePath>,
): Promise<void> =>
  lock.commit(
    rewriteStageZero(read, () => Array.from(byPath.values())),
    'update',
    { verified: (path) => upToDate.has(path) },
  );

const stageEditedGitmodules = async (
  ctx: Context,
  byPath: Map<IndexPathKey, StageZeroEntry>,
  mover: SubmoduleMover,
): Promise<void> => {
  if (!mover.editedGitmodules()) return;
  const key = keyOfPath(GITMODULES_FILE);
  byPath.set(key, await stagedGitmodules(ctx, byPath.get(key)));
};

const repathItem = (pathRules: IndexPathRules, item: PlanItem): RepathedItem => ({
  item,
  moves: item.entries.map((from) => {
    const to = repathedEntry(from, repath(from, item.source, item.target));
    pathRules.validateIndexPath(to.path, NO_PARSER_OFFSET, to.mode);
    return { from, to };
  }),
});

// `withPath` returns a plain entry; the relocated one is merged as its source was.
const repathedEntry = (from: StageZeroEntry, path: FilePath): StageZeroEntry => ({
  ...withPath(from, { path }),
  flags: from.flags,
});

const renameEach = async (
  ctx: Context,
  repathed: ReadonlyArray<RepathedItem>,
  mover: SubmoduleMover,
  opts: MvOptions,
): Promise<ReadonlyArray<ExecutedItem>> => {
  const run = opts.skipErrors === true ? renameOrSkip : renameOrThrow;
  const executed: ExecutedItem[] = [];
  for (const { item, moves } of repathed) {
    const outcome = await run(ctx, item);
    if (outcome === 'renamed' && item.kind === 'submodule') await followGitlinks(mover, item);
    executed.push({ item, moves, outcome });
  }
  return executed;
};

// A second loop, as git's: every named source is renamed before the first submodule inside a
// directory is followed, which fixes what a refusal leaves done. A directory whose rename was
// refused is followed too, as git does.
const followDirectories = async (
  mover: SubmoduleMover,
  executed: ReadonlyArray<ExecutedItem>,
): Promise<void> => {
  for (const { item } of executed) {
    if (item.kind === 'directory') await followGitlinks(mover, item);
  }
};

// Outside the rename's `try`: a refusal of the follow is never collected by `skipErrors`.
const followGitlinks = async (mover: SubmoduleMover, { gitlinks }: PlanItem): Promise<void> => {
  for (const gitlink of gitlinks) await mover.follow(gitlink);
};

const renameOrThrow = async (ctx: Context, item: PlanItem): Promise<'renamed'> => {
  // git meets a directory's missing parent only at the rename; a file's was refused while
  // planning. Asked here because a port's `rename` makes missing parents.
  // Stryker disable next-line StringLiteral: equivalent — another literal asks a file's parent again, and planning already found it a directory.
  if (item.kind !== 'file') await assertParentDirectory(ctx, item.source, item.target);
  await renameInWorkingTree(ctx, item.source, item.target);
  return 'renamed';
};

const renameOrSkip = async (ctx: Context, item: PlanItem): Promise<'renamed' | 'skipped'> => {
  const targetWasAbsent = (await lstatOrUndefined(ctx, item.target)) === undefined;
  try {
    return await renameOrThrow(ctx, item);
  } catch (err) {
    if (!(err instanceof TsgitError)) throw err;
    if (targetWasAbsent && abandonsSource(item)) await removePartialMove(ctx, item.target);
    return 'skipped';
  }
};

// An item without index moves leaves the index at its source, so what it moved stays.
const abandonsSource = (item: PlanItem): boolean =>
  item.kind === 'directory' && item.retained.length === 0 && item.entries.length > 0;

const removePartialMove = async (ctx: Context, target: FilePath): Promise<void> => {
  if ((await lstatOrUndefined(ctx, target)) === undefined) return;
  await discardDirectory(ctx, target);
};

// A directory's index entries move even when its rename was refused: git moves the
// members it could address and leaves the rest where they were.
const movesIndex = ({ item, outcome }: ExecutedItem): boolean =>
  outcome === 'renamed' || item.kind === 'directory';

const renameSkipsOf = (executed: ReadonlyArray<ExecutedItem>): ReadonlyArray<MvSkipped> =>
  executed
    .filter(({ outcome }) => outcome === 'skipped')
    .map(({ item }) => ({ source: item.source, reason: 'rename-failed' }));

// After the whole loop: a later source may have been renamed into the abandoned
// directory, so a per-item cleanup would delete it too early. Only a directory is
// cleaned: the index replacement rule can drop a skipped file's entry, and its path
// then names whatever now stands there, which git keeps.
const removeAbandonedSources = async (
  ctx: Context,
  index: MoveIndex,
  executed: ReadonlyArray<ExecutedItem>,
): Promise<void> => {
  for (const { item, outcome } of executed) {
    if (item.kind !== 'directory' || outcome !== 'skipped') continue;
    if (classifySource(index, item.source).kind !== 'untracked') continue;
    await discardDirectory(ctx, item.source);
  }
};

/** The index as read, its merged entries still to be rewritten. */
interface IndexAsRead extends MoveIndex {
  readonly byPath: Map<IndexPathKey, StageZeroEntry>;
}

const NO_INDEX: Pick<GitIndex, 'entries' | 'indexMtime'> = { entries: [] };

const readIndexForMove = async (ctx: Context): Promise<IndexAsRead> => {
  const index = await readIndex(ctx).catch((err: unknown) => {
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return NO_INDEX;
    throw err;
  });
  return { read: index.entries, indexMtime: index.indexMtime, ...entriesByPath(index.entries) };
};

// git writes no unmerged entry as skip-worktree, so any stage of a path answers for the others.
const entriesByPath = (
  entries: ReadonlyArray<IndexEntry>,
): Pick<IndexAsRead, 'byPath' | 'unmerged' | 'unmergedGitlinks'> => {
  const byPath = new Map<IndexPathKey, StageZeroEntry>();
  const unmerged = new Map<IndexPathKey, IndexEntry>();
  const unmergedGitlinks = new Set<IndexPathKey>();
  for (const entry of entries) {
    const key = indexPathKey(entry);
    if (isStageZero(entry)) {
      byPath.set(key, entry);
      continue;
    }
    unmerged.set(key, entry);
    if (entry.mode === FILE_MODE.GITLINK) unmergedGitlinks.add(key);
  }
  return { byPath, unmerged, unmergedGitlinks };
};

const refreshScope = async (ctx: Context, indexMtime: GitIndex['indexMtime']) => ({
  ...scopeOf(await buildCheckinAttributeProvider(ctx), indexMtime, createLeadingPathScanner(ctx)),
  executableBit: await readExecutableBitTrust(ctx),
  statCheck: await readStatCheck(ctx),
});

/**
 * A moved entry as git's refresh leaves it when it is up to date: a skip-worktree entry as it
 * is, without a look at its file; an unchanged one with the stat the rename left. `undefined`
 * when the content differs: the entry keeps the stat it was read with.
 */
const settleMoved = async (
  ctx: Context,
  to: StageZeroEntry,
  scope: () => Promise<ComparisonScope>,
): Promise<StageZeroEntry | undefined> => {
  if (to.flags.skipWorktree) return to;
  const { delta, refreshed } = await compareAndRefresh(ctx, to, await scope());
  if (delta.status !== 'unchanged') return undefined;
  return refreshed ?? to;
};

/**
 * git's `rename_index_entry_at`: each moved entry is refreshed at its new path. The paths
 * returned are up to date; any other is left to the racy smudge of the index write.
 */
const refreshMoved = async (
  ctx: Context,
  { byPath, indexMtime }: IndexAsRead,
  moves: ReadonlyArray<IndexMove>,
): Promise<ReadonlySet<FilePath>> => {
  const upToDate = new Set<FilePath>();
  // Built for the first entry that is compared: a move that compares none reads no policy.
  const scope = lazily(() => refreshScope(ctx, indexMtime));
  for (const { to } of moves) {
    // Another source has overwritten this one: its entry names a file that is gone.
    if (byPath.get(indexPathKey(to)) !== to) continue;
    const settled = await settleMoved(ctx, to, scope);
    if (settled === undefined) continue;
    upToDate.add(to.path);
    byPath.set(indexPathKey(to), settled);
  }
  return upToDate;
};

const plannedMoves = (planned: ReadonlyArray<PlanItem>): ReadonlyArray<MvMove> => {
  const moves: MvMove[] = [];
  for (const item of planned) {
    for (const entry of item.entries) {
      moves.push({ from: entry.path, to: repath(entry, item.source, item.target) });
    }
  }
  // equivalent-mutant: a move set has unique `from` paths, so `a.from === b.from` is
  // unreachable; the tie-branch (0), the `<`/`>` boundary variants, and the second
  // ternary's value are all indistinguishable for an insertion sort over distinct keys
  // (it only ever moves an element on the strictly-less `-1` result).
  return moves.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
};

const applyToIndex = (
  byPath: Map<IndexPathKey, IndexEntry>,
  moves: ReadonlyArray<IndexMove>,
): void => {
  for (const { from } of moves) byPath.delete(indexPathKey(from));
  const remaining = Array.from(byPath.values());
  for (const { to } of moves) {
    for (const conflict of conflictsWith(byPath, remaining, to.path)) {
      byPath.delete(indexPathKey(conflict));
    }
    byPath.set(indexPathKey(to), to);
  }
};

// Git's replacement: a file where a directory is needed, or a directory's entries
// where a file now lands, leave the index. `remaining` keeps index order for the search.
const conflictsWith = (
  byPath: ReadonlyMap<IndexPathKey, IndexEntry>,
  remaining: ReadonlyArray<IndexEntry>,
  path: FilePath,
): ReadonlyArray<IndexEntry> => [
  ...entriesAtLeadingDirectories(byPath, path),
  ...entriesBeneath(remaining, path),
];
