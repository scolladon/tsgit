/**
 * git's `require_clean_work_tree`: a `cherry-pick` (and, later, `revert`/
 * `rebase`) refuses to start unless the index matches HEAD (no staged changes),
 * the working tree matches the index (no unstaged changes), and there are no
 * unmerged entries. Collects every offending path and throws `WORKING_TREE_DIRTY`.
 */
import { workingTreeDirty } from '../../../domain/commands/error.js';
import type { EscapedFlatTree } from '../../../domain/diff/flat-tree.js';
import { comparePaths } from '../../../domain/diff/index.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import { escapedPathOf, viewOfEscaped } from '../../../domain/git-index/index-path-key.js';
import { FILE_MODE } from '../../../domain/objects/file-mode.js';
import type { FileMode, FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { compareAndRefresh, scopeOf } from '../../primitives/compare-working-tree-entry.js';
import { flattenEscapedTree } from '../../primitives/flatten-tree.js';
import { acquireOptionalIndexLock } from '../../primitives/internal/index-lock.js';
import { buildCheckinAttributeProvider } from '../../primitives/internal/read-gitattributes.js';
import type { IsVerified } from '../../primitives/internal/smudge-racily-clean.js';
import { createLeadingPathScanner } from '../../primitives/internal/symlinked-leading-path.js';
import {
  assertValuesPresent,
  type GitmodulesRow,
  gitmodulesRowAt,
} from '../../primitives/parse-gitmodules.js';
import { readExecutableBitTrust } from '../../primitives/read-executable-bit-trust.js';
import { readIndex } from '../../primitives/read-index.js';
import { readStatCheck } from '../../primitives/read-stat-check.js';
import { updateIndexIfAble } from './refresh-index.js';
import {
  configuredSubmoduleIgnore,
  isGitmodulesUnmerged,
  readGitmodulesRows,
  type SubmoduleIgnore,
} from './submodule-state.js';

interface PartitionedIndex {
  readonly stage0: ReadonlyArray<IndexEntry>;
  readonly unmerged: ReadonlyArray<FilePath>;
}

/** Split the index into stage-0 entries and the paths of any unmerged entries. */
const partitionIndex = (entries: ReadonlyArray<IndexEntry>): PartitionedIndex => {
  const stage0: IndexEntry[] = [];
  const unmerged: FilePath[] = [];
  for (const entry of entries) {
    if (entry.flags.stage === 0) stage0.push(entry);
    else unmerged.push(entry.path);
  }
  return { stage0, unmerged };
};

const isGitlink = (mode: FileMode): boolean => mode === FILE_MODE.GITLINK;

type HeadSide = { readonly mode: FileMode } | undefined;

/** Which gitlink differences between the index and HEAD a caller's git counterpart ignores. */
interface GitlinkPolicy {
  readonly ignoresChange: (path: FilePath, head: HeadSide, entry: IndexEntry) => boolean;
  readonly ignoresRemoval: (path: FilePath, head: { readonly mode: FileMode }) => boolean;
}

type ConfiguredIgnores = ReadonlyMap<FilePath, SubmoduleIgnore>;

/** A gitlink-to-gitlink difference, or a gitlink added or removed; a gitlink turning into a file never is one. */
const isGitlinkDifference = (head: HeadSide, entry: IndexEntry): boolean =>
  isGitlink(entry.mode) && (head === undefined || isGitlink(head.mode));

/** A configured mode other than `all` asks git to look at the gitlink even where it would otherwise skip it. */
const asksToSee = (mode: SubmoduleIgnore | undefined): boolean =>
  mode !== undefined && mode !== 'all';

/**
 * `require_clean_work_tree`'s staged side (rebase, pull): a gitlink difference is skipped
 * unless the submodule's configured mode asks to see it — git sets its ignore flag and lets
 * `is_submodule_ignored` replace it with the configured mode, so `none`, `untracked` and
 * `dirty` count the change while `all` and an unconfigured submodule do not.
 */
const preflightPolicy = (modes: ConfiguredIgnores): GitlinkPolicy => ({
  ignoresChange: (path, head, entry) =>
    isGitlinkDifference(head, entry) && !asksToSee(modes.get(path)),
  ignoresRemoval: (path, head) => isGitlink(head.mode) && !asksToSee(modes.get(path)),
});

/** The sequencer's `index_differs_from(HEAD)`: a gitlink difference counts unless the configured mode is `all`. */
const sequencerPolicy = (modes: ConfiguredIgnores): GitlinkPolicy => ({
  ignoresChange: (path, head, entry) =>
    isGitlinkDifference(head, entry) && modes.get(path) === 'all',
  ignoresRemoval: (path, head) => isGitlink(head.mode) && modes.get(path) === 'all',
});

/** The gitlinks the index changes, adds or removes against HEAD: git's index diff asks for the mode
 *  of no other, nor of an unmerged one. */
const differingGitlinks = (
  entries: ReadonlyArray<IndexEntry>,
  headFlat: EscapedFlatTree,
): ReadonlySet<FilePath> => {
  const moved = partitionIndex(entries).stage0.filter((entry) => {
    const head = headFlat.entries.get(escapedPathOf(entry));
    return isGitlinkDifference(head, entry) && head?.id !== entry.id;
  });
  const removed = new Map([...headFlat.entries].filter(([, head]) => isGitlink(head.mode)));
  for (const entry of entries) removed.delete(escapedPathOf(entry));
  return new Set([
    ...moved.map((entry) => entry.path),
    ...Array.from(removed.keys(), viewOfEscaped),
  ]);
};

/** Every gitlink the index or HEAD records. */
const gitlinkPaths = (
  stage0: ReadonlyArray<IndexEntry>,
  headFlat: EscapedFlatTree,
): ReadonlySet<FilePath> => {
  const paths = new Set<FilePath>();
  for (const entry of stage0) if (isGitlink(entry.mode)) paths.add(entry.path);
  for (const [path, head] of headFlat.entries)
    if (isGitlink(head.mode)) paths.add(viewOfEscaped(path));
  return paths;
};

/** git's in-process submodule config for one run: `.gitmodules` is read at its first need and kept. */
export interface SubmoduleIgnoreModes {
  /** The mode the submodule's configuration declares for `path`; the repository config is read each time. */
  readonly ignoreOf: (path: FilePath) => Promise<SubmoduleIgnore | undefined>;
  /** Whether git's diff leaves the gitlink at `path` out: its mode is `all`, or its row declares
   *  none while the index holds `.gitmodules` unmerged at the time of asking. */
  readonly hidesGitlink: (path: FilePath) => Promise<boolean>;
}

const gitmodulesRowsOver = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<GitmodulesRow>> => {
  const { workDir } = ctx.layout;
  if (workDir === undefined) return [];
  const rows = await readGitmodulesRows(ctx, { workDir, entries });
  assertValuesPresent(rows);
  return rows;
};

/** git's diff over an index that holds a gitlink reads `.gitmodules`, and refuses a key without a value. */
export const assertGitlinkRowsReadable = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  if (entries.some(({ mode }) => isGitlink(mode))) await gitmodulesRowsOver(ctx, entries);
};

const currentGitmodulesRows = async (ctx: Context): Promise<ReadonlyArray<GitmodulesRow>> =>
  gitmodulesRowsOver(ctx, (await readIndex(ctx)).entries);

export const submoduleIgnoreModes = (ctx: Context): SubmoduleIgnoreModes => {
  let kept: Promise<ReadonlyArray<GitmodulesRow>> | undefined;
  const rows = (): Promise<ReadonlyArray<GitmodulesRow>> => {
    kept ??= currentGitmodulesRows(ctx);
    return kept;
  };
  const ignoreOf = async (path: FilePath): Promise<SubmoduleIgnore | undefined> =>
    configuredSubmoduleIgnore(ctx, path, await rows());
  const hidesGitlink = async (path: FilePath): Promise<boolean> => {
    if (gitmodulesRowAt(await rows(), path) === undefined) return false;
    const mode = await ignoreOf(path);
    if (mode !== undefined) return mode === 'all';
    return isGitmodulesUnmerged((await readIndex(ctx)).entries);
  };
  return { ignoreOf, hidesGitlink };
};

/** The mode of each gitlink at `paths`; a bad repository value refuses here. */
const configuredIgnores = async (
  modes: SubmoduleIgnoreModes,
  paths: ReadonlySet<FilePath>,
): Promise<ConfiguredIgnores> => {
  const configured = new Map<FilePath, SubmoduleIgnore>();
  for (const path of paths) {
    const mode = await modes.ignoreOf(path);
    if (mode !== undefined) configured.set(path, mode);
  }
  return configured;
};

interface Policies {
  readonly preflight: GitlinkPolicy;
  readonly sequencer: GitlinkPolicy;
}

const policiesFor = async (
  ctx: Context,
  gitlinks: ReadonlySet<FilePath>,
  modes: SubmoduleIgnoreModes = submoduleIgnoreModes(ctx),
): Promise<Policies> => {
  const configured = await configuredIgnores(modes, gitlinks);
  return { preflight: preflightPolicy(configured), sequencer: sequencerPolicy(configured) };
};

/** Paths whose index (id, mode) differs from the flattened HEAD tree, incl. staged deletions. */
const stagedDirtyAgainst = (
  headFlat: EscapedFlatTree,
  stage0: ReadonlyArray<IndexEntry>,
  policy: GitlinkPolicy,
): ReadonlyArray<FilePath> => {
  const indexPaths = new Set(stage0.map(escapedPathOf));
  const dirty: FilePath[] = [];
  for (const entry of stage0) {
    const head = headFlat.entries.get(escapedPathOf(entry));
    if (policy.ignoresChange(entry.path, head, entry)) continue;
    if (head === undefined || head.id !== entry.id || head.mode !== entry.mode) {
      dirty.push(entry.path);
    }
  }
  for (const [path, head] of headFlat.entries) {
    if (indexPaths.has(path)) continue;
    const view = viewOfEscaped(path);
    if (!policy.ignoresRemoval(view, head)) dirty.push(view);
  }
  return dirty;
};

/** What the scan of the tracked files found, and what a refresh of their stat data would write back. */
interface UnstagedScan {
  readonly dirty: ReadonlyArray<FilePath>;
  readonly refreshed: ReadonlyArray<IndexEntry>;
  readonly verified: IsVerified;
}

const scopeFor = async (ctx: Context, indexMtime: GitIndex['indexMtime']) => ({
  ...scopeOf(
    await buildCheckinAttributeProvider(ctx),
    indexMtime,
    // One leading-path memo for the whole pass: a shared directory is lstat-ed once.
    createLeadingPathScanner(ctx),
  ),
  executableBit: await readExecutableBitTrust(ctx),
  statCheck: await readStatCheck(ctx),
});

/** Tracked, on-disk paths whose working copy differs from the index, with the stat data to refresh. */
const scanUnstaged = async (
  ctx: Context,
  stage0: ReadonlyArray<IndexEntry>,
  indexMtime: GitIndex['indexMtime'],
): Promise<UnstagedScan> => {
  const scope = await scopeFor(ctx, indexMtime);
  const dirty: FilePath[] = [];
  const refreshed: IndexEntry[] = [];
  const upToDate = new Set<FilePath>();
  for (const entry of stage0) {
    // Skip-worktree (sparse-excluded) entries are intentionally off-disk.
    if (entry.flags.skipWorktree) {
      upToDate.add(escapedPathOf(entry));
      continue;
    }
    // git runs these pre-flights with submodules ignored: a moved checkout is not a change.
    if (entry.mode === FILE_MODE.GITLINK) continue;
    const comparison = await compareAndRefresh(ctx, entry, scope);
    if (comparison.refreshed !== undefined) refreshed.push(comparison.refreshed);
    if (comparison.delta.status === 'unchanged') upToDate.add(escapedPathOf(entry));
    else dirty.push(entry.path);
  }
  return { dirty, refreshed, verified: (path) => upToDate.has(path) };
};

/** What `require_clean_work_tree` leaves for the rest of a run once it has passed. */
export interface WorkTreePreflight {
  /** The submodule ignore modes git keeps in its process for the run, so the picks judge the index by them. */
  readonly modes: SubmoduleIgnoreModes;
  /** The staged gitlink differences the pre-flight let through, in raw-byte order — what the onto checkout keeps. */
  readonly carried: ReadonlyArray<FilePath>;
}

/**
 * `require_clean_work_tree`, answering what it read on the way: git keeps the submodule ignore
 * modes in its process for the rest of the run, so a rebase's picks judge the index by them
 * rather than by the `.gitmodules` the detached checkout happens to hold; and the gitlink
 * differences it skipped are the ones git's checkout of `onto` keeps in the index.
 */
export const cleanWorkTreePreflight = async (
  ctx: Context,
  headTree: ObjectId,
): Promise<WorkTreePreflight> => {
  const lock = await acquireOptionalIndexLock(ctx);
  try {
    const index = await readIndex(ctx);
    const { stage0, unmerged } = partitionIndex(index.entries);
    const headFlat = await flattenEscapedTree(ctx, headTree);
    const modes = submoduleIgnoreModes(ctx);
    const { preflight } = await policiesFor(ctx, differingGitlinks(index.entries, headFlat), modes);
    const refused = stagedDirtyAgainst(headFlat, stage0, preflight);
    const unstaged = await scanUnstaged(ctx, stage0, index.indexMtime);
    // git writes the refreshed stat data before it refuses or goes on.
    await updateIndexIfAble(lock, index, unstaged.refreshed, unstaged.verified);
    refuseDirtyWorkTree([...unmerged, ...refused, ...unstaged.dirty]);
    return { modes, carried: carriedPast(headFlat, stage0, refused) };
  } finally {
    await lock?.release();
  }
};

/** Every index difference from HEAD the pre-flight did not refuse, in raw-byte order. */
const carriedPast = (
  headFlat: EscapedFlatTree,
  stage0: ReadonlyArray<IndexEntry>,
  refused: ReadonlyArray<FilePath>,
): ReadonlyArray<FilePath> => {
  const refusedSet = new Set(refused);
  return stagedDirtyAgainst(headFlat, stage0, EVERY_DIFFERENCE)
    .filter((path) => !refusedSet.has(path))
    .sort(comparePaths);
};

export const assertCleanWorkTree = async (ctx: Context, headTree: ObjectId): Promise<void> => {
  await cleanWorkTreePreflight(ctx, headTree);
};

const refuseDirtyWorkTree = (paths: ReadonlyArray<FilePath>): void => {
  const dirty = new Set<FilePath>(paths);
  // Raw-byte path order matches git's refusal; the Set's insertion order
  // (unmerged, staged-dirty, unstaged-dirty) is not faithful for non-ASCII paths.
  if (dirty.size > 0) {
    throw workingTreeDirty({ localChanges: [...dirty].sort(comparePaths), untracked: [] });
  }
};

/** Throws `WORKING_TREE_DIRTY` naming `dirty`, deduplicated, in git's raw-byte order. */
const refuseDirty = (dirty: ReadonlyArray<FilePath>): void => {
  if (dirty.length === 0) return;
  throw workingTreeDirty({ localChanges: [...new Set(dirty)].sort(comparePaths), untracked: [] });
};

/**
 * git's sequencer pre-flight for `cherry-pick` and `revert` (`index_differs_from`):
 * refuses unmerged entries and an index that differs from HEAD, but tolerates
 * unstaged work-tree changes (the merge's would-overwrite check guards those).
 */
export const assertCleanIndex = async (ctx: Context, headTree: ObjectId): Promise<void> => {
  const { entries } = await readIndex(ctx);
  const { stage0, unmerged } = partitionIndex(entries);
  const headFlat = await flattenEscapedTree(ctx, headTree);
  const { sequencer } = await policiesFor(ctx, differingGitlinks(entries, headFlat));
  refuseDirty([...unmerged, ...stagedDirtyAgainst(headFlat, stage0, sequencer)]);
};

/** The `--no-commit` pre-flight: staged changes ride along, only unmerged entries refuse. */
export const assertNoUnmergedEntries = async (ctx: Context): Promise<void> => {
  refuseDirty(partitionIndex((await readIndex(ctx)).entries).unmerged);
};

/** Tracked paths whose working copy differs from the index, in git's raw-byte order. */
export const unstagedChangePaths = async (ctx: Context): Promise<ReadonlyArray<FilePath>> => {
  const index = await readIndex(ctx);
  const { stage0 } = partitionIndex(index.entries);
  return [...(await scanUnstaged(ctx, stage0, index.indexMtime)).dirty].sort(comparePaths);
};

/** Paths whose index entry differs from `headTree`, in git's raw-byte order. */
export const stagedChangePaths = async (
  ctx: Context,
  headTree: ObjectId,
  modes?: SubmoduleIgnoreModes,
): Promise<ReadonlyArray<FilePath>> => {
  const { entries } = await readIndex(ctx);
  const { stage0 } = partitionIndex(entries);
  const headFlat = await flattenEscapedTree(ctx, headTree);
  const { sequencer } = await policiesFor(ctx, differingGitlinks(entries, headFlat), modes);
  return [...stagedDirtyAgainst(headFlat, stage0, sequencer)].sort(comparePaths);
};

/** How the index differs from a tree, as git's `index_has_changes` sees it and what it hides. */
export interface IndexDifferences {
  /** Differences git refuses to merge over, in raw-byte order. */
  readonly refused: ReadonlyArray<FilePath>;
  /** Gitlink differences a configured `all` hides from that check; the two-way checkout keeps them. */
  readonly carried: ReadonlyArray<FilePath>;
}

/** git's `index_has_changes(HEAD)` before a merge strategy runs, with the gitlinks it skips told apart. */
export const indexDifferences = async (
  ctx: Context,
  headTree: ObjectId,
): Promise<IndexDifferences> => {
  const { entries } = await readIndex(ctx);
  const { stage0 } = partitionIndex(entries);
  const headFlat = await flattenEscapedTree(ctx, headTree);
  // git's merge saves the work tree's state first, which asks for the mode of every gitlink.
  const { sequencer } = await policiesFor(ctx, gitlinkPaths(stage0, headFlat));
  const refused = new Set(stagedDirtyAgainst(headFlat, stage0, sequencer));
  const every = stagedDirtyAgainst(headFlat, stage0, EVERY_DIFFERENCE);
  return {
    refused: [...refused].sort(comparePaths),
    carried: every.filter((path) => !refused.has(path)).sort(comparePaths),
  };
};

/** Nothing is skipped: every index difference from HEAD counts. */
const EVERY_DIFFERENCE: GitlinkPolicy = {
  ignoresChange: () => false,
  ignoresRemoval: () => false,
};

/**
 * The staged changes the pre-flight let through, in raw-byte order — gitlink differences
 * whatever their ignore mode. git's checkout of `onto` keeps them in the index (its two-way
 * rule keeps what the index holds on a path both trees agree on), so the replay carries them.
 */
export const stagedGitlinkChanges = async (
  ctx: Context,
  headTree: ObjectId,
  modes?: SubmoduleIgnoreModes,
): Promise<ReadonlyArray<FilePath>> => {
  const { entries } = await readIndex(ctx);
  const { stage0 } = partitionIndex(entries);
  // HEAD is flattened once and read under both policies.
  const headFlat = await flattenEscapedTree(ctx, headTree);
  const { preflight } = await policiesFor(ctx, differingGitlinks(entries, headFlat), modes);
  return carriedPast(headFlat, stage0, stagedDirtyAgainst(headFlat, stage0, preflight));
};
