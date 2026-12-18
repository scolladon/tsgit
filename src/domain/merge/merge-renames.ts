import type { FlatTree, FlatTreeEntry } from '../diff/flat-tree.js';
import { kindOf } from '../diff/mode-kind.js';
import { sortByPath } from '../diff/path-compare.js';
import type { FileMode, FilePath, ObjectId } from '../objects/index.js';
import type { DirectoryRenameMode } from './directory-renames.js';
import type { ContentMergeContext, MergeConflict } from './merge-types.js';
import { settledId, settledMode } from './settled-sides.js';

/** One side's rename of a merge-base path, as git's ort pairs it. */
export interface MergeRename {
  readonly oldPath: FilePath;
  readonly newPath: FilePath;
  /**
   * The source's three-way result, content-merged by the caller when both
   * sides changed it and the other side added the destination (ort's
   * rename/add): it meets that addition as an add/add. A split rename whose
   * new path the other side holds carries it on both halves.
   */
  readonly mergedSource?: FlatTreeEntry;
}

/** The renames each side made from the merge base. */
export interface MergeRenames {
  readonly ours: ReadonlyArray<MergeRename>;
  readonly theirs: ReadonlyArray<MergeRename>;
  /** How a directory one side renamed carries the other side's paths along; `none` when absent. */
  readonly directoryRenames?: DirectoryRenameMode;
}

export const NO_MERGE_RENAMES: MergeRenames = { ours: [], theirs: [] };

/** Where each side held a path a rename moved — ort's `pathnames[0..2]`. */
export interface SidePaths {
  readonly base: FilePath;
  readonly ours: FilePath;
  readonly theirs: FilePath;
}

/** A rename/rename(1to2) whose two destinations both stand: ort stages one merged blob at each. */
export interface SplitRename {
  readonly base: FlatTreeEntry;
  readonly paths: SidePaths;
  readonly ours: FlatTreeEntry;
  readonly theirs: FlatTreeEntry;
}

/** What ort's `path_conflict` mark says went wrong at a path. */
export type PathConflictType = 'rename-delete' | 'rename-rename';

/** The three trees with every rename's base and other-side entries moved to its new path. */
export interface RenamedMergeInput {
  readonly base: FlatTree | undefined;
  readonly ours: FlatTree | undefined;
  readonly theirs: FlatTree | undefined;
  /** Rename sources whose entries moved away, merged as deleted. */
  readonly vacated: ReadonlySet<FilePath>;
  readonly sidePaths: ReadonlyMap<FilePath, SidePaths>;
  /** Paths ort always conflicts on once renames pair them (rename/delete, rename/rename). */
  readonly forced: ReadonlyMap<FilePath, MergeConflict>;
  readonly splitRenames: ReadonlyArray<SplitRename>;
  /** Paths that never settle clean, whatever their contents merge to. */
  readonly pathConflicts: ReadonlyMap<FilePath, PathConflictType>;
}

type Entries = Map<FilePath, FlatTreeEntry>;

type Side = 'ours' | 'theirs';

interface Moving {
  readonly side: Side;
  readonly base: Entries;
  readonly renamingSide: Entries;
  readonly other: Entries;
  readonly otherRenames: ReadonlyMap<FilePath, FilePath>;
  readonly vacated: Set<FilePath>;
  readonly sidePaths: Map<FilePath, SidePaths>;
  readonly forced: Map<FilePath, MergeConflict>;
  readonly splitRenames: SplitRename[];
  readonly pathConflicts: Map<FilePath, PathConflictType>;
}

const hasRenames = (renames: MergeRenames): boolean =>
  renames.ours.length > 0 || renames.theirs.length > 0;

const byOldPath = (renames: ReadonlyArray<MergeRename>): ReadonlyMap<FilePath, FilePath> =>
  new Map(renames.map((rename) => [rename.oldPath, rename.newPath]));

const sameEntry = (a: FlatTreeEntry, b: FlatTreeEntry): boolean =>
  a.id === b.id && a.mode === b.mode;

const sideIds = (side: Side, entry: FlatTreeEntry) =>
  side === 'ours'
    ? { ourId: entry.id, ourMode: entry.mode }
    : { theirId: entry.id, theirMode: entry.mode };

const sidePathsFor = (side: Side, { oldPath, newPath }: MergeRename): SidePaths =>
  side === 'ours'
    ? { base: oldPath, ours: newPath, theirs: oldPath }
    : { base: oldPath, ours: oldPath, theirs: newPath };

const vacate = (moving: Moving, oldPath: FilePath): void => {
  moving.base.delete(oldPath);
  moving.other.delete(oldPath);
  moving.vacated.add(oldPath);
};

/** The base and the other side's edit join the renaming side's at the new path. */
const moveIntoRename = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
  const kept = moving.other.get(rename.oldPath) as FlatTreeEntry;
  vacate(moving, rename.oldPath);
  moving.base.set(rename.newPath, original);
  moving.other.set(rename.newPath, kept);
  moving.sidePaths.set(rename.newPath, sidePathsFor(moving.side, rename));
};

/** ort's rename/delete: the base follows the rename, which always conflicts there. */
const renameDelete = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
  vacate(moving, rename.oldPath);
  moving.base.set(rename.newPath, original);
  moving.forced.set(rename.newPath, {
    type: 'rename-delete',
    path: rename.newPath,
    baseId: original.id,
    baseMode: original.mode,
    ...sideIds(moving.side, moving.renamingSide.get(rename.newPath) as FlatTreeEntry),
  });
};

/** The source's three-way result: the side that changed it, else the caller's content merge. */
const sourceResult = (
  rename: MergeRename,
  original: FlatTreeEntry,
  kept: FlatTreeEntry,
  renamed: FlatTreeEntry,
): FlatTreeEntry | undefined => {
  if (sameEntry(kept, original)) return renamed;
  if (sameEntry(renamed, original)) return kept;
  const id = settledId(original.id, kept.id, renamed.id);
  if (id !== undefined) return { id, mode: settledMode(original.mode, kept.mode, renamed.mode) };
  return rename.mergedSource;
};

/**
 * ort's rename/add: the source's three-way result replaces the renaming
 * side's entry and meets the other side's addition as an add/add. A source
 * both sides changed is taken only once the caller content-merged it.
 */
const renameAdd = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
  const kept = moving.other.get(rename.oldPath);
  if (kept === undefined) {
    moving.pathConflicts.set(rename.newPath, 'rename-delete');
    return;
  }
  const renamed = moving.renamingSide.get(rename.newPath) as FlatTreeEntry;
  const result = sourceResult(rename, original, kept, renamed);
  if (result === undefined) return;
  vacate(moving, rename.oldPath);
  moving.renamingSide.set(rename.newPath, result);
};

interface Destination {
  readonly path: FilePath;
  readonly entries: Entries;
}

const forceRenameRename = (moving: Moving, path: FilePath, ids: object): void => {
  moving.forced.set(path, { ...ids, type: 'rename-rename', path });
};

const forceUnlessAdded = (
  moving: Moving,
  side: Side,
  destination: Destination,
  opposite: Entries,
): void => {
  if (opposite.has(destination.path)) {
    moving.pathConflicts.set(destination.path, 'rename-rename');
    return;
  }
  const entry = destination.entries.get(destination.path) as FlatTreeEntry;
  // A half back at the source joins the base already in conflict there.
  forceRenameRename(moving, destination.path, {
    ...moving.forced.get(destination.path),
    ...sideIds(side, entry),
  });
};

/** A split's destination the opposite side holds too: both carry the source's merge. */
const mergeTakenSplit = (rename: MergeRename, ours: Destination, theirs: Destination): void => {
  const taken = theirs.entries.has(ours.path) || ours.entries.has(theirs.path);
  if (!taken || rename.mergedSource === undefined) return;
  ours.entries.set(ours.path, rename.mergedSource);
  theirs.entries.set(theirs.path, rename.mergedSource);
};

/**
 * ort's rename/rename(1to2): the source and both destinations each keep their
 * one stage — but a destination the opposite side also added there is left
 * to merge as that add/add, as ort's collision handling does.
 */
const renameRename = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
  const otherPath = moving.otherRenames.get(rename.oldPath) as FilePath;
  const renaming = { path: rename.newPath, entries: moving.renamingSide };
  const otherSide = { path: otherPath, entries: moving.other };
  const [ours, theirs] = moving.side === 'ours' ? [renaming, otherSide] : [otherSide, renaming];
  mergeTakenSplit(rename, ours, theirs);
  forceRenameRename(moving, rename.oldPath, { baseId: original.id, baseMode: original.mode });
  forceUnlessAdded(moving, 'ours', ours, theirs.entries);
  forceUnlessAdded(moving, 'theirs', theirs, ours.entries);
  // Both sides' renames reach here; record the split once, from ours' pass.
  if (moving.side === 'ours') recordSplit(moving, { ours, theirs }, rename.oldPath, original);
};

/** A split both of whose destinations stand, neither taken by the opposite side's add. */
const recordSplit = (
  moving: Moving,
  destinations: { readonly ours: Destination; readonly theirs: Destination },
  source: FilePath,
  original: FlatTreeEntry,
): void => {
  const { ours, theirs } = destinations;
  if (theirs.entries.has(ours.path) || ours.entries.has(theirs.path)) return;
  moving.splitRenames.push({
    base: original,
    paths: { base: source, ours: ours.path, theirs: theirs.path },
    ours: ours.entries.get(ours.path) as FlatTreeEntry,
    theirs: theirs.entries.get(theirs.path) as FlatTreeEntry,
  });
};

/** ort's type change: one of the two is a regular file and the other is not. */
const changesType = (kept: FlatTreeEntry | undefined, renamed: FlatTreeEntry): boolean =>
  kept !== undefined && (kindOf(kept.mode) === 'file') !== (kindOf(renamed.mode) === 'file');

type RenameHandler = (moving: Moving, rename: MergeRename, original: FlatTreeEntry) => void;

/** ort's rename shape, by what the other side did with the source and the target. */
const handlerFor = (moving: Moving, rename: MergeRename): RenameHandler => {
  const otherTarget = moving.otherRenames.get(rename.oldPath);
  if (otherTarget === rename.newPath) return bothRenamedAlike;
  if (otherTarget !== undefined) return renameRename;
  const renamed = moving.renamingSide.get(rename.newPath) as FlatTreeEntry;
  if (changesType(moving.other.get(rename.oldPath), renamed)) return moveBase;
  if (moving.other.has(rename.newPath)) return renameAdd;
  if (!moving.other.has(rename.oldPath)) return renameDelete;
  return moveIntoRename;
};

const applyRename = (moving: Moving, rename: MergeRename): void => {
  const original = moving.base.get(rename.oldPath);
  if (original === undefined) return;
  handlerFor(moving, rename)(moving, rename, original);
};

interface SideRenames {
  readonly moving: Moving;
  readonly renames: ReadonlyArray<MergeRename>;
}

/** ort walks both sides' renames together: where two bring a base to one path, the last old path wins. */
const applyInOldPathOrder = (sides: ReadonlyArray<SideRenames>): void => {
  const queued = sides.flatMap(({ moving, renames }) =>
    renames.map((rename) => ({ moving, rename })),
  );
  for (const { moving, rename } of sortByPath(queued, (one) => one.rename.oldPath)) {
    applyRename(moving, rename);
  }
};

/** Both sides renamed the source to the same path: only the base moves — once, as it leaves the source. */
const bothRenamedAlike = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
  moving.vacated.add(rename.oldPath);
  moveBaseHeldAt(moving, rename, original, rename.newPath);
};

/** The other side's entry, if any, is no version of the renamed one: it stays where the source was. */
const moveBase = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void =>
  moveBaseHeldAt(moving, rename, original, rename.oldPath);

/** `heldAt` is the path ort says the base held: none but the new one when both sides moved it alike. */
const moveBaseHeldAt = (
  moving: Moving,
  { oldPath, newPath }: MergeRename,
  original: FlatTreeEntry,
  heldAt: FilePath,
): void => {
  moving.base.delete(oldPath);
  moving.base.set(newPath, original);
  moving.sidePaths.set(newPath, { base: heldAt, ours: newPath, theirs: newPath });
};

/** A side whose tree was absent keeps no entry a rename could move. */
const asTree = (entries: Entries, original: FlatTree | undefined): FlatTree | undefined =>
  original === undefined ? undefined : { entries };

type Shared = Pick<
  Moving,
  'base' | 'vacated' | 'sidePaths' | 'forced' | 'splitRenames' | 'pathConflicts'
>;

const movingFor = (
  shared: Shared,
  side: Side,
  sides: { readonly renamingSide: Entries; readonly other: Entries },
  otherRenames: ReadonlyArray<MergeRename>,
): Moving => ({ ...shared, ...sides, side, otherRenames: byOldPath(otherRenames) });

/**
 * git's ort moves each renamed path's merge-base and other-side versions to
 * the rename's destination before the per-path merge, so a file renamed on
 * one side and edited on the other merges into the new path; rename/delete
 * and rename/rename(1to2) are forced conflicts, rename/add an add/add.
 */
export function applyMergeRenames(
  base: FlatTree | undefined,
  ours: FlatTree | undefined,
  theirs: FlatTree | undefined,
  renames: MergeRenames,
): RenamedMergeInput {
  if (base === undefined || !hasRenames(renames)) {
    return { ...nothingFound(), base, ours, theirs };
  }
  const ourEntries: Entries = new Map(ours?.entries);
  const theirEntries: Entries = new Map(theirs?.entries);
  const shared = sharedMoving(base);
  const intoOurs = { renamingSide: ourEntries, other: theirEntries };
  const intoTheirs = { renamingSide: theirEntries, other: ourEntries };
  const oursMoving = movingFor(shared, 'ours', intoOurs, renames.theirs);
  const theirsMoving = movingFor(shared, 'theirs', intoTheirs, renames.ours);
  applyInOldPathOrder([
    { moving: oursMoving, renames: renames.ours },
    { moving: theirsMoving, renames: renames.theirs },
  ]);
  return {
    ...shared,
    base: { entries: shared.base },
    ours: asTree(ourEntries, ours),
    theirs: asTree(theirEntries, theirs),
  };
}

/** What both sides' renames move into: the merge base, and every finding they share. */
const sharedMoving = (base: FlatTree): Shared => ({
  ...nothingFound(),
  base: new Map(base.entries),
});

const nothingFound = (): Omit<Shared, 'base'> => ({
  vacated: new Set(),
  sidePaths: new Map(),
  forced: new Map(),
  splitRenames: [],
  pathConflicts: new Map(),
});

/** A rename/add whose source both sides changed: ort content-merges that source first. */
export interface CollidingSourceMerge {
  readonly rename: MergeRename;
  /** The source's merge, at its old path, each side read where it holds it. */
  readonly merge: ContentMergeContext;
  /** The source's three-way mode. */
  readonly mode: FileMode;
}

interface SideTrees {
  readonly side: Side;
  readonly base: FlatTree;
  readonly renaming: FlatTree;
  readonly other: FlatTree;
  readonly otherRenames: ReadonlyMap<FilePath, FilePath>;
}

// ort's `1 + 2 * call_depth` at the outermost merge: the source's markers outgrow the add/add's.
const SOURCE_MERGE_EXTRA_MARKER_SIZE = 1;

const sourceMergeContext = (
  original: FlatTreeEntry,
  sides: { readonly our: FlatTreeEntry; readonly their: FlatTreeEntry },
  sidePaths: SidePaths,
): ContentMergeContext => ({
  path: sidePaths.base,
  baseId: original.id,
  ourId: sides.our.id,
  theirId: sides.their.id,
  baseMode: original.mode,
  ourMode: sides.our.mode,
  theirMode: sides.their.mode,
  sidePaths,
  extraMarkerSize: SOURCE_MERGE_EXTRA_MARKER_SIZE,
});

const sourceMerge = (
  trees: SideTrees,
  rename: MergeRename,
  original: FlatTreeEntry,
  kept: FlatTreeEntry,
): CollidingSourceMerge => {
  const renamed = trees.renaming.entries.get(rename.newPath) as FlatTreeEntry;
  const [our, their] = trees.side === 'ours' ? [renamed, kept] : [kept, renamed];
  const merge = sourceMergeContext(original, { our, their }, sidePathsFor(trees.side, rename));
  return { rename, merge, mode: settledMode(original.mode, our.mode, their.mode) };
};

const collidesWithAddition = (trees: SideTrees, rename: MergeRename): boolean =>
  !trees.otherRenames.has(rename.oldPath) && trees.other.entries.has(rename.newPath);

interface ChangedSource {
  readonly original: FlatTreeEntry;
  readonly kept: FlatTreeEntry;
}

/** The versions of a source both sides changed and still hold, which only a content merge settles. */
const changedByBoth = (trees: SideTrees, rename: MergeRename): ChangedSource | undefined => {
  const original = trees.base.entries.get(rename.oldPath);
  const kept = trees.other.entries.get(rename.oldPath);
  if (original === undefined || kept === undefined) return undefined;
  const renamed = trees.renaming.entries.get(rename.newPath) as FlatTreeEntry;
  if (changesType(kept, renamed)) return undefined;
  const isSettled = sourceResult(rename, original, kept, renamed) !== undefined;
  return isSettled ? undefined : { original, kept };
};

const sideCollisions = (
  trees: SideTrees,
  renames: ReadonlyArray<MergeRename>,
): CollidingSourceMerge[] =>
  renames.flatMap((rename) => {
    if (!collidesWithAddition(trees, rename)) return [];
    const changed = changedByBoth(trees, rename);
    return changed === undefined
      ? []
      : [sourceMerge(trees, rename, changed.original, changed.kept)];
  });

/** One side as the one that renames, against the other. */
const sideTrees = (
  side: Side,
  base: FlatTree,
  { renaming, other }: Pick<SideTrees, 'renaming' | 'other'>,
  otherRenames: ReadonlyArray<MergeRename>,
): SideTrees => ({ side, base, renaming, other, otherRenames: byOldPath(otherRenames) });

const bothWays = (
  base: FlatTree,
  ours: FlatTree,
  theirs: FlatTree,
  renames: MergeRenames,
): readonly [SideTrees, SideTrees] => [
  sideTrees('ours', base, { renaming: ours, other: theirs }, renames.theirs),
  sideTrees('theirs', base, { renaming: theirs, other: ours }, renames.ours),
];

/** Whether a source needs its own merge once its destination is taken, wherever directory renames move that. */
export const canNeedSourceMerge = (
  base: FlatTree,
  ours: FlatTree,
  theirs: FlatTree,
  renames: MergeRenames,
): boolean => {
  const [ourSide, theirSide] = bothWays(base, ours, theirs, renames);
  return (
    renames.ours.some(
      (rename) =>
        ourSide.otherRenames.has(rename.oldPath) || changedByBoth(ourSide, rename) !== undefined,
    ) || renames.theirs.some((rename) => changedByBoth(theirSide, rename) !== undefined)
  );
};

/**
 * The rename/add sources both sides changed, which ort content-merges before
 * the add/add at the destination; the caller runs each merge, stores the
 * result and hands it back as the rename's `mergedSource`.
 */
export function collidingSourceMerges(
  base: FlatTree | undefined,
  ours: FlatTree,
  theirs: FlatTree,
  renames: MergeRenames,
): ReadonlyArray<CollidingSourceMerge> {
  if (base === undefined) return [];
  const [ourSide, theirSide] = bothWays(base, ours, theirs, renames);
  return [...sideCollisions(ourSide, renames.ours), ...sideCollisions(theirSide, renames.theirs)];
}

/** A source both sides renamed apart, one of whose new paths the other side holds. */
export interface TakenSplit {
  readonly renames: readonly [MergeRename, MergeRename];
  /** The source's merge, each side read at its own new path. */
  readonly merge: ContentMergeContext;
  /** The source's three-way mode. */
  readonly mode: FileMode;
  /** The source's three-way result when no content merge is needed. */
  readonly settled: ObjectId | undefined;
}

const takenSplit = (
  base: FlatTree,
  ours: FlatTree,
  theirs: FlatTree,
  renames: readonly [MergeRename, MergeRename],
): TakenSplit | undefined => {
  const [mine, other] = renames;
  const original = base.entries.get(mine.oldPath);
  if (original === undefined) return undefined;
  if (!theirs.entries.has(mine.newPath) && !ours.entries.has(other.newPath)) return undefined;
  const our = ours.entries.get(mine.newPath) as FlatTreeEntry;
  const their = theirs.entries.get(other.newPath) as FlatTreeEntry;
  const sidePaths = { base: mine.oldPath, ours: mine.newPath, theirs: other.newPath };
  return {
    renames,
    merge: sourceMergeContext(original, { our, their }, sidePaths),
    mode: settledMode(original.mode, our.mode, their.mode),
    settled: settledId(original.id, our.id, their.id),
  };
};

/**
 * ort's rename/rename(1to2) whose new paths the other side already holds:
 * the source is content-merged between the two new paths, and the caller
 * hands the stored result back as both renames' `mergedSource`.
 */
export const takenSplits = (
  base: FlatTree,
  ours: FlatTree,
  theirs: FlatTree,
  renames: MergeRenames,
): ReadonlyArray<TakenSplit> => {
  const theirRenames = new Map(renames.theirs.map((rename) => [rename.oldPath, rename]));
  return renames.ours.flatMap((mine) => {
    const other = theirRenames.get(mine.oldPath);
    if (other === undefined || other.newPath === mine.newPath) return [];
    return takenSplit(base, ours, theirs, [mine, other]) ?? [];
  });
};
