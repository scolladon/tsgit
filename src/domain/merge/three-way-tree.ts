import type { EscapedFlatTree, FlatTree, FlatTreeEntry } from '../diff/flat-tree.js';
import { MAX_FLAT_TREE_ENTRIES } from '../diff/flat-tree.js';
import { isSameKind, kindOf } from '../diff/mode-kind.js';
import { sortByPath } from '../diff/path-compare.js';
import { wellFormed } from '../objects/encoding.js';
import type { FileMode, FilePath, ObjectId } from '../objects/index.js';
import { FILE_MODE } from '../objects/index.js';
import { applyDirectoryRenames } from './directory-renames.js';
import { invalidMergeInput, invalidMergeTree } from './error.js';
import {
  type DirectoryBlockers,
  directoriesAbove,
  directoryBlockers,
  type MergeSide,
  type PathEntries,
} from './file-directory.js';
import { DEFAULT_MERGE_LABELS, type MergeLabels } from './merge-labels.js';
import {
  applyMergeRenames,
  type MergeRenames,
  NO_MERGE_RENAMES,
  type PathConflictType,
  type RenamedMergeInput,
  type SidePaths,
  type SplitRename,
} from './merge-renames.js';
import type {
  ContentMergeContext,
  ContentMergeResult,
  MergeConflict,
  MergeOutcome,
  TreeMergeResult,
} from './merge-types.js';
import { MAX_CONFLICT_OUTPUT_BYTES } from './merge-types.js';
import { modesClash, settledId, settledMode } from './settled-sides.js';
import type { OrtVariant } from './strategy-options.js';

export type ContentMerger = (
  ctx: ContentMergeContext,
  base: Uint8Array | undefined,
  ours: Uint8Array,
  theirs: Uint8Array,
) => Promise<ContentMergeResult> | ContentMergeResult;

// Placeholder handed to ContentMerger callbacks, which read real blob bytes
// via the ids on the context; immutable because it is zero-length.
const EMPTY_BYTES = new Uint8Array(0);

function entriesEqual(a: FlatTreeEntry, b: FlatTreeEntry): boolean {
  return a.id === b.id && a.mode === b.mode;
}

function isGitlink(mode: FileMode): boolean {
  return mode === FILE_MODE.GITLINK;
}

function enforcePerInputCap(tree: FlatTree | undefined, side: string): void {
  if (tree !== undefined && tree.entries.size > MAX_FLAT_TREE_ENTRIES) {
    throw invalidMergeTree(`${side} FlatTree exceeds MAX_FLAT_TREE_ENTRIES`);
  }
}

function buildUnionPaths(
  base: FlatTree | undefined,
  ours: FlatTree | undefined,
  theirs: FlatTree | undefined,
  vacated: ReadonlySet<FilePath>,
): Set<FilePath> {
  const paths = new Set<FilePath>(vacated);
  for (const tree of [base, ours, theirs]) {
    if (tree === undefined) continue;
    for (const path of tree.entries.keys()) paths.add(path);
  }
  if (paths.size > MAX_FLAT_TREE_ENTRIES) {
    throw invalidMergeTree('union FlatTree exceeds MAX_FLAT_TREE_ENTRIES');
  }
  return paths;
}

function conflictOutcome(conflict: MergeConflict): MergeOutcome {
  return { status: 'conflict', conflict };
}

function addAddConflict(
  path: FilePath,
  ourEntry: FlatTreeEntry,
  theirEntry: FlatTreeEntry,
): MergeOutcome {
  return conflictOutcome({
    type: 'add-add',
    path,
    ourId: ourEntry.id,
    theirId: theirEntry.id,
    ourMode: ourEntry.mode,
    theirMode: theirEntry.mode,
  });
}

function modifyDeleteConflict(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry | undefined,
  their: FlatTreeEntry | undefined,
): MergeOutcome {
  return conflictOutcome({
    type: 'modify-delete',
    path,
    baseId: base.id,
    baseMode: base.mode,
    ...(our === undefined ? {} : { ourId: our.id, ourMode: our.mode }),
    ...(their === undefined ? {} : { theirId: their.id, theirMode: their.mode }),
  });
}

function typeChangeConflict(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
): MergeOutcome {
  return conflictOutcome({
    type: 'type-change',
    path,
    baseId: base.id,
    ourId: our.id,
    theirId: their.id,
    baseMode: base.mode,
    ourMode: our.mode,
    theirMode: their.mode,
  });
}

function gitlinkConflict(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
): MergeOutcome {
  return conflictOutcome({
    type: 'gitlink',
    path,
    baseId: base.id,
    ourId: our.id,
    theirId: their.id,
    baseMode: base.mode,
    ourMode: our.mode,
    theirMode: their.mode,
  });
}

/** The modify side counts as untouched (ort's `blob_unchanged`); the caller owns the byte comparison. */
export type BlobUnchanged = (
  path: FilePath,
  base: FlatTreeEntry,
  side: FlatTreeEntry,
) => Promise<boolean>;

function resolveOneSideAbsent(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  present: FlatTreeEntry,
  which: MergeSide,
  { blobUnchanged, keepsUnchanged }: PathScope,
): MergeOutcome | Promise<MergeOutcome> {
  if (base === undefined) {
    return { status: 'resolved-known', path, id: present.id, mode: present.mode };
  }
  if (entriesEqual(base, present)) {
    return keepsUnchanged(path)
      ? modifyDeleteOutcome(path, base, present, which)
      : { status: 'resolved-deleted', path };
  }
  if (blobUnchanged !== undefined && base.mode === present.mode) {
    return blobUnchanged(path, base, present).then((unchanged) =>
      unchanged && !keepsUnchanged(path)
        ? { status: 'resolved-deleted', path }
        : modifyDeleteOutcome(path, base, present, which),
    );
  }
  return modifyDeleteOutcome(path, base, present, which);
}

function modifyDeleteOutcome(
  path: FilePath,
  base: FlatTreeEntry,
  present: FlatTreeEntry,
  which: MergeSide,
): MergeOutcome {
  return which === 'our'
    ? modifyDeleteConflict(path, base, present, undefined)
    : modifyDeleteConflict(path, base, undefined, present);
}

async function resolveContentMerge(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  mode: FileMode,
  contentMerger: ContentMerger,
): Promise<MergeOutcome> {
  const ctx: ContentMergeContext = {
    path,
    baseId: base.id,
    ourId: our.id,
    theirId: their.id,
    baseMode: base.mode,
    ourMode: our.mode,
    theirMode: their.mode,
  };
  // The domain tree-merge has no blob bytes on hand; the ContentMerger
  // supplies real content via its closure, using
  // ctx.baseId/ourId/theirId to read blobs. These placeholders are never
  // used by a well-behaved callback.
  const result = await contentMerger(ctx, undefined, EMPTY_BYTES, EMPTY_BYTES);
  if (result.status === 'clean') {
    enforceOutputCap(result.bytes, 'clean bytes');
    if (result.id !== undefined) {
      return { status: 'resolved-known', path, id: result.id, mode };
    }
    return { status: 'resolved-merged', path, bytes: result.bytes, mode };
  }
  enforceOutputCap(result.markedBytes, 'marked bytes');
  return conflictOutcome({
    type: result.conflictType,
    path,
    baseId: base.id,
    ourId: our.id,
    theirId: their.id,
    baseMode: base.mode,
    ourMode: our.mode,
    theirMode: their.mode,
    conflictContent: result.markedBytes,
    mergedMode: mode,
  });
}

function resolveKindDispatch(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  contentMerger: ContentMerger,
  scope: PathScope,
): MergeOutcome | Promise<MergeOutcome> {
  if (!isSameKind(our.mode, their.mode)) {
    return distinctTypesConflict(path, base, our, their, scope);
  }
  if (isGitlink(our.mode)) {
    return isGitlink(base.mode)
      ? gitlinkConflict(path, base, our, their)
      : typeChangeConflict(path, base, our, their);
  }
  if (isSymlinkKind(our.mode)) {
    return symlinkPair(path, base, our, their, scope.variant);
  }
  if (!isSameKind(base.mode, our.mode)) {
    return resolveKindChangedBase(path, base, our, their, contentMerger);
  }
  const mode = settledMode(base.mode, our.mode, their.mode);
  return resolveContentMerge(path, base, our, their, mode, contentMerger);
}

function modeClashConflict(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  mergedId: ObjectId,
): MergeOutcome {
  return conflictOutcome({
    type: base === undefined ? 'add-add' : 'content',
    path,
    ...sideIdsAt('base', base),
    ...sideIdsAt('our', our),
    ...sideIdsAt('their', their),
    mergedId,
    contentVerdict: 'clean',
  });
}

function settleById(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
): MergeOutcome | undefined {
  if (!isSameKind(our.mode, their.mode)) return undefined;
  const id = settledId(base?.id, our.id, their.id);
  if (id === undefined) return undefined;
  if (modesClash(base?.mode, our.mode, their.mode)) {
    return modeClashConflict(path, base, our, their, id);
  }
  return {
    status: 'resolved-known',
    path,
    id,
    mode: settledMode(base?.mode, our.mode, their.mode),
  };
}

function resolveBothPresent(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  contentMerger: ContentMerger,
  scope: PathScope,
): MergeOutcome | Promise<MergeOutcome> {
  if (!isSameKind(our.mode, their.mode) && scope.movedBases.has(path)) {
    return distinctTypesConflict(path, base, our, their, scope);
  }
  const ourUnchanged = entriesEqual(base, our);
  const theirUnchanged = entriesEqual(base, their);
  if (ourUnchanged && theirUnchanged) {
    return { status: 'unchanged', path, id: base.id, mode: base.mode };
  }
  if (ourUnchanged) {
    return { status: 'resolved-known', path, id: their.id, mode: their.mode };
  }
  if (theirUnchanged) {
    return { status: 'resolved-known', path, id: our.id, mode: our.mode };
  }
  const settled = settleById(path, base, our, their);
  if (settled !== undefined) return settled;
  return resolveKindDispatch(path, base, our, their, contentMerger, scope);
}

function isRegularKind(mode: FileMode): boolean {
  return kindOf(mode) === 'file';
}

function isSymlinkKind(mode: FileMode): boolean {
  return mode === FILE_MODE.SYMLINK;
}

/** A label ends up in a file name, which carries no byte that is not UTF-8. */
function flattenLabel(label: string): string {
  return wellFormed(label).replace(/\//g, '_');
}

export function uniquePath(reserved: Set<FilePath>, base: FilePath, label: string): FilePath {
  const stem = `${base}~${flattenLabel(label)}`;
  let candidate = stem as FilePath;
  let n = 0;
  while (reserved.has(candidate)) {
    candidate = `${stem}_${n}` as FilePath;
    n += 1;
  }
  reserved.add(candidate);
  return candidate;
}

interface DistinctTypesPaths {
  readonly ourPath: FilePath;
  readonly theirPath: FilePath;
}

/** A regular file gives way to anything else; a gitlink and a symlink both move, as neither can share the path. */
function distinctTypesPaths(
  path: FilePath,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  scope: PathScope,
): DistinctTypesPaths {
  const ourMoves = isRegularKind(our.mode) || !isRegularKind(their.mode);
  const theirMoves = !isRegularKind(our.mode);
  return {
    ourPath: ourMoves ? uniquePath(scope.reserved(), path, scope.labels.ours) : path,
    theirPath: theirMoves ? uniquePath(scope.reserved(), path, scope.labels.theirs) : path,
  };
}

function distinctTypesBase(
  base: FlatTreeEntry | undefined,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  paths: DistinctTypesPaths,
): Pick<MergeConflict, 'baseId' | 'baseMode' | 'basePath'> {
  if (base === undefined) return {};
  const basePath = basePathOf(base, our, their, paths);
  return { baseId: base.id, baseMode: base.mode, ...(basePath === undefined ? {} : { basePath }) };
}

function basePathOf(
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  paths: DistinctTypesPaths,
): FilePath | undefined {
  if (isSameKind(base.mode, our.mode)) return paths.ourPath;
  if (isSameKind(base.mode, their.mode)) return paths.theirPath;
  return undefined;
}

function distinctTypesConflict(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  scope: PathScope,
): MergeOutcome {
  const paths = distinctTypesPaths(path, our, their, scope);
  return conflictOutcome({
    type: 'distinct-types',
    path,
    ...distinctTypesBase(base, our, their, paths),
    ourId: our.id,
    ourMode: our.mode,
    theirId: their.id,
    theirMode: their.mode,
    ...paths,
  });
}

/** merge-ort.c's `merge_3way` symlink case: `-X ours` / `-X theirs` keep that side's link cleanly. */
function favouredSymlink(
  path: FilePath,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  variant: OrtVariant,
): MergeOutcome {
  const kept = variant === 'ours' ? our : their;
  return { status: 'resolved-known', path, id: kept.id, mode: kept.mode };
}

function symlinkPair(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  variant: OrtVariant | undefined,
): MergeOutcome {
  if (variant !== undefined) return favouredSymlink(path, our, their, variant);
  return symlinkPairConflict(path, base, our, their);
}

function symlinkPairConflict(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
): MergeOutcome {
  return conflictOutcome({
    type: 'content',
    path,
    baseId: base.id,
    baseMode: base.mode,
    ourId: our.id,
    ourMode: our.mode,
    theirId: their.id,
    theirMode: their.mode,
  });
}

async function resolveKindChangedBase(
  path: FilePath,
  base: FlatTreeEntry,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  contentMerger: ContentMerger,
): Promise<MergeOutcome> {
  const contentResult = await mergeBaseless(path, our, their, contentMerger);
  if (contentResult.tag === 'resolved') return contentResult.outcome;
  if (contentResult.tag === 'clean-split') {
    return conflictOutcome({
      type: 'content',
      path,
      baseId: base.id,
      baseMode: base.mode,
      ourId: our.id,
      ourMode: our.mode,
      theirId: their.id,
      theirMode: their.mode,
      conflictContent: contentResult.bytes,
      contentVerdict: 'clean',
    });
  }
  return conflictOutcome({
    type: contentResult.conflictType,
    path,
    baseId: base.id,
    baseMode: base.mode,
    ourId: our.id,
    ourMode: our.mode,
    theirId: their.id,
    theirMode: their.mode,
    conflictContent: contentResult.bytes,
  });
}

function enforceOutputCap(bytes: Uint8Array, label: string): void {
  if (bytes.length > MAX_CONFLICT_OUTPUT_BYTES) {
    throw invalidMergeInput(`contentMerger returned oversize ${label}`);
  }
}

type BaselessContentResult =
  | {
      readonly tag: 'resolved';
      readonly outcome: Extract<MergeOutcome, { status: 'resolved-known' | 'resolved-merged' }>;
    }
  | { readonly tag: 'clean-split'; readonly bytes: Uint8Array }
  | {
      readonly tag: 'conflict';
      readonly bytes: Uint8Array;
      readonly conflictType: 'content' | 'binary';
    };

async function mergeBaseless(
  path: FilePath,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  contentMerger: ContentMerger,
): Promise<BaselessContentResult> {
  const ctx: ContentMergeContext = {
    path,
    ourId: our.id,
    theirId: their.id,
    ourMode: our.mode,
    theirMode: their.mode,
  };
  const result = await contentMerger(ctx, undefined, EMPTY_BYTES, EMPTY_BYTES);
  if (result.status === 'clean') {
    enforceOutputCap(result.bytes, 'clean bytes');
    if (our.mode === their.mode) {
      if (result.id !== undefined) {
        return {
          tag: 'resolved',
          outcome: { status: 'resolved-known', path, id: result.id, mode: our.mode },
        };
      }
      return {
        tag: 'resolved',
        outcome: { status: 'resolved-merged', path, bytes: result.bytes, mode: our.mode },
      };
    }
    return { tag: 'clean-split', bytes: result.bytes };
  }
  enforceOutputCap(result.markedBytes, 'marked bytes');
  return { tag: 'conflict', bytes: result.markedBytes, conflictType: result.conflictType };
}

async function resolveAddAdd(
  path: FilePath,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  contentMerger: ContentMerger,
  scope: PathScope,
): Promise<MergeOutcome> {
  const settled = settleById(path, undefined, our, their);
  if (settled !== undefined) return settled;
  if (!isSameKind(our.mode, their.mode)) {
    return distinctTypesConflict(path, undefined, our, their, scope);
  }
  if (isRegularKind(our.mode)) {
    return mergeAddAddContent(path, our, their, contentMerger);
  }
  if (isSymlinkKind(our.mode) && scope.variant !== undefined) {
    return favouredSymlink(path, our, their, scope.variant);
  }
  return addAddConflict(path, our, their);
}

/** Two regular files added at one path: merge their content without a base. */
async function mergeAddAddContent(
  path: FilePath,
  our: FlatTreeEntry,
  their: FlatTreeEntry,
  contentMerger: ContentMerger,
): Promise<MergeOutcome> {
  const contentResult = await mergeBaseless(path, our, their, contentMerger);
  if (contentResult.tag === 'resolved') return contentResult.outcome;
  return conflictOutcome({
    type: 'add-add',
    path,
    ourId: our.id,
    theirId: their.id,
    ourMode: our.mode,
    theirMode: their.mode,
    conflictContent: contentResult.bytes,
    contentVerdict: contentResult.tag === 'clean-split' ? 'clean' : contentResult.conflictType,
  });
}

/** What every path's resolution shares: marker labels, taken paths, and the `-X` side. */
interface PathScope {
  readonly labels: MergeLabels;
  /** The names a file that moves aside may not take. */
  readonly reserved: () => Set<FilePath>;
  readonly variant: OrtVariant | undefined;
  readonly blobUnchanged: BlobUnchanged | undefined;
  readonly blockers: DirectoryBlockers;
  /** Paths a rename brought to, or back to, their base: two kinds there never share a path, whatever either side kept. */
  readonly movedBases: Pick<ReadonlySet<FilePath>, 'has'>;
  /** A file its side renamed and left as it was is no clean deletion. */
  readonly keepsUnchanged: (path: FilePath) => boolean;
}

/** The name a side's file takes when a directory keeps its path. */
function movedAside(path: FilePath, which: MergeSide, scope: PathScope): FilePath {
  const label = which === 'our' ? scope.labels.ours : scope.labels.theirs;
  return uniquePath(scope.reserved(), path, label);
}

/** git's CONFLICT (file/directory): the file steps aside to `<path>~<label>`, the directory keeps the path. */
function fileDirectoryConflict(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  present: FlatTreeEntry,
  which: MergeSide,
  scope: PathScope,
): MergeOutcome {
  const moved = movedAside(path, which, scope);
  return conflictOutcome({
    type: 'file-directory',
    path,
    ...sideIdsAt('base', base),
    ...sideIdsAt(which, present),
    ...(base === undefined ? {} : { basePath: moved }),
    [`${which}Path`]: moved,
  });
}

function stepAside(
  outcome: MergeOutcome,
  path: FilePath,
  base: FlatTreeEntry | undefined,
  present: FlatTreeEntry,
  which: MergeSide,
  scope: PathScope,
): MergeOutcome {
  const isSurvivingFile = outcome.status !== 'resolved-deleted';
  return isSurvivingFile ? fileDirectoryConflict(path, base, present, which, scope) : outcome;
}

/** A path only one side holds; a file there meeting the other side's directory moves aside. */
function resolveSoleSide(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  present: FlatTreeEntry,
  which: MergeSide,
  scope: PathScope,
): MergeOutcome | Promise<MergeOutcome> {
  const outcome = resolveOneSideAbsent(path, base, present, which, scope);
  if (!scope.blockers[which].has(path)) return outcome;
  const settle = (o: MergeOutcome) => stepAside(o, path, base, present, which, scope);
  return outcome instanceof Promise ? outcome.then(settle) : settle(outcome);
}

function resolvePath(
  path: FilePath,
  base: FlatTreeEntry | undefined,
  our: FlatTreeEntry | undefined,
  their: FlatTreeEntry | undefined,
  contentMerger: ContentMerger,
  scope: PathScope,
): MergeOutcome | Promise<MergeOutcome> {
  if (our === undefined && their === undefined) {
    return { status: 'resolved-deleted', path };
  }
  if (our === undefined) return resolveSoleSide(path, base, their!, 'their', scope);
  if (their === undefined) return resolveSoleSide(path, base, our, 'our', scope);
  if (base === undefined) {
    return resolveAddAdd(path, our, their, contentMerger, scope);
  }
  return resolveBothPresent(path, base, our, their, contentMerger, scope);
}

const sideIdsAt = (side: 'base' | 'our' | 'their', entry: FlatTreeEntry | undefined) =>
  entry === undefined ? {} : { [`${side}Id`]: entry.id, [`${side}Mode`]: entry.mode };

/** A file its side moved but left as it was is in conflict over its new place, not over a deletion. */
function asLocated(outcome: MergeOutcome, kept: FlatTreeEntry): MergeOutcome {
  if (outcome.status !== 'conflict' || outcome.conflict.type !== 'modify-delete') return outcome;
  if (kept.id !== outcome.conflict.baseId) return outcome;
  return conflictOutcome({
    ...outcome.conflict,
    type: 'file-location',
    mergedId: kept.id,
    mergedMode: kept.mode,
  });
}

/** An outcome that settled on one file. */
type SettledFile = Extract<MergeOutcome, { readonly mode: FileMode }>;

const isSettledFile = (outcome: MergeOutcome): outcome is SettledFile => 'mode' in outcome;

/** The settled content by id, or by bytes when the domain cannot name it. */
const settledContent = (
  settled: SettledFile,
): Pick<MergeConflict, 'mergedId' | 'conflictContent'> =>
  settled.status === 'resolved-merged'
    ? { conflictContent: settled.bytes }
    : { mergedId: settled.id };

/** ort's `path_conflict`: a marked path never merges clean, whatever its contents settle to. */
function asPathConflict(
  type: PathConflictKind,
  outcome: MergeOutcome,
  path: FilePath,
  entries: PathEntries,
): MergeOutcome {
  if (isSettledFile(outcome)) return settledPathConflict(type, outcome, path, entries);
  return asLocated(outcome, (entries[1] ?? entries[2]) as FlatTreeEntry);
}

function settledPathConflict(
  type: PathConflictKind,
  settled: SettledFile,
  path: FilePath,
  [base, our, their]: PathEntries,
): MergeOutcome {
  return conflictOutcome({
    type,
    path,
    ...sideIdsAt('base', base),
    ...sideIdsAt('our', our),
    ...sideIdsAt('their', their),
    ...settledContent(settled),
    mergedMode: settled.mode,
  });
}

/** Directory renames move paths before file renames pair them; a side-less merge has none. */
function withDirectoryRenames(
  base: FlatTree | undefined,
  ours: FlatTree | undefined,
  theirs: FlatTree | undefined,
  renames: MergeRenames,
) {
  if (ours === undefined || theirs === undefined) {
    return {
      ours,
      theirs,
      renames,
      fileLocations: new Set<FilePath>(),
      vacated: new Set<FilePath>(),
      sidePaths: new Map<FilePath, SidePaths>(),
      clean: true,
    };
  }
  return applyDirectoryRenames(base, ours, theirs, renames);
}

function extractConflicts(outcomes: ReadonlyArray<MergeOutcome>): ReadonlyArray<MergeConflict> {
  const out: MergeConflict[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'conflict') out.push(outcome.conflict);
  }
  return out;
}

/** A rename's content merge learns where each side held the path, for git's `<label>:<path>` markers. */
function withSidePaths(
  contentMerger: ContentMerger,
  sidePaths: ReadonlyMap<FilePath, SidePaths>,
): ContentMerger {
  if (sidePaths.size === 0) return contentMerger;
  return (ctx, base, ours, theirs) => {
    const paths = sidePaths.get(ctx.path);
    const located = paths === undefined ? ctx : { ...ctx, sidePaths: paths };
    return contentMerger(located, base, ours, theirs);
  };
}

/** git's `merge_modes` for a split: a side that kept the base mode yields the other's. */
const splitMode = ({ base, ours, theirs }: SplitRename): FileMode =>
  settledMode(base.mode, ours.mode, theirs.mode);

type SplitContent =
  { readonly id: ObjectId } | { readonly bytes: Uint8Array } | { readonly kind: 'own-sides' };

const OWN_SIDES: SplitContent = { kind: 'own-sides' };

/** ort's `was_binary_blob`: a conflict whose result is our blob at our mode leaves each destination as it is. */
const isOursUntouched = (id: ObjectId | undefined, { base, ours, theirs }: SplitRename): boolean =>
  id === ours.id && settledMode(base.mode, ours.mode, theirs.mode) === ours.mode;

/** ort's `handle_content_merge`: an unchanged side yields the other, else the sides merge. */
async function splitContent(
  split: SplitRename,
  contentMerger: ContentMerger,
): Promise<SplitContent> {
  const { base, ours, theirs } = split;
  const settled = settledId(base.id, ours.id, theirs.id);
  if (settled !== undefined) return { id: settled };
  const ctx: ContentMergeContext = {
    path: split.paths.base,
    baseId: base.id,
    ourId: ours.id,
    theirId: theirs.id,
    baseMode: base.mode,
    ourMode: ours.mode,
    theirMode: theirs.mode,
    sidePaths: split.paths,
    extraMarkerSize: 1,
  };
  const result = await contentMerger(ctx, undefined, EMPTY_BYTES, EMPTY_BYTES);
  if (result.status === 'conflict') {
    return isOursUntouched(result.id, split) ? OWN_SIDES : { bytes: result.markedBytes };
  }
  return result.id === undefined ? { bytes: result.bytes } : { id: result.id };
}

/**
 * ort stages a rename/rename(1to2)'s merged content at both destinations; a
 * merged blob the domain cannot name rides as `conflictContent` for the caller
 * to write.
 */
async function settleSplitRenames(
  forced: ReadonlyMap<FilePath, MergeConflict>,
  splits: ReadonlyArray<SplitRename>,
  contentMerger: ContentMerger,
): Promise<ReadonlyMap<FilePath, MergeConflict>> {
  if (splits.length === 0) return forced;
  const settled = new Map(forced);
  for (const split of splits) {
    const content = await splitContent(split, contentMerger);
    if ('kind' in content) continue;
    const mode = splitMode(split);
    const staged = (id: 'ourId' | 'theirId') =>
      'id' in content ? { [id]: content.id } : { conflictContent: content.bytes };
    const ours = settled.get(split.paths.ours) as MergeConflict;
    const theirs = settled.get(split.paths.theirs) as MergeConflict;
    settled.set(split.paths.ours, { ...ours, ourMode: mode, ...staged('ourId') });
    settled.set(split.paths.theirs, { ...theirs, theirMode: mode, ...staged('theirId') });
  }
  return settled;
}

/** The engine entry for escaped-keyed inputs: a view-keyed `FlatTree` does not type-check here. */
export const mergeEscapedTrees = (
  base: EscapedFlatTree | undefined,
  ours: EscapedFlatTree | undefined,
  theirs: EscapedFlatTree | undefined,
  contentMerger: ContentMerger,
  labels?: MergeLabels,
  renames?: MergeRenames,
  variant?: OrtVariant,
  blobUnchanged?: BlobUnchanged,
): Promise<TreeMergeResult> =>
  mergeTrees(base, ours, theirs, contentMerger, labels, renames, variant, blobUnchanged);

export async function mergeTrees(
  base: FlatTree | undefined,
  ours: FlatTree | undefined,
  theirs: FlatTree | undefined,
  contentMerger: ContentMerger,
  labels: MergeLabels = DEFAULT_MERGE_LABELS,
  renames: MergeRenames = NO_MERGE_RENAMES,
  variant?: OrtVariant,
  blobUnchanged?: BlobUnchanged,
): Promise<TreeMergeResult> {
  enforcePerInputCap(base, 'base');
  enforcePerInputCap(ours, 'ours');
  enforcePerInputCap(theirs, 'theirs');
  const plan = planTreeMerge(base, ours, theirs, renames);
  const scope = pathScope(plan, { labels, variant, blobUnchanged });
  const merger = withSidePaths(contentMerger, plan.sidePaths);
  const { forced, splitRenames } = plan.renamed;
  const forcedConflicts = await settleSplitRenames(forced, splitRenames, contentMerger);
  const outcomes = await resolvePaths(plan, forcedConflicts, merger, scope);
  const conflicts = extractConflicts(outcomes);
  return { outcomes, conflicts, cleanMerge: conflicts.length === 0 && plan.located.clean };
}

/** Every path the merge visits, in git's order, once directory and file renames moved them. */
interface TreeMergePlan {
  readonly located: ReturnType<typeof withDirectoryRenames>;
  readonly renamed: RenamedMergeInput;
  readonly paths: ReadonlySet<FilePath>;
  readonly sortedPaths: ReadonlyArray<FilePath>;
  readonly sidePaths: RenamedMergeInput['sidePaths'];
  readonly pathConflicts: ReadonlyMap<FilePath, PathConflictKind>;
  readonly heldAlike: ReadonlySet<FilePath>;
}

/** A path ort marks as conflicted: by a directory rename, or by a rename that met a deletion or a rename. */
type PathConflictKind = PathConflictType | 'file-location';

function planTreeMerge(
  base: FlatTree | undefined,
  ours: FlatTree | undefined,
  theirs: FlatTree | undefined,
  renames: MergeRenames,
): TreeMergePlan {
  const located = withDirectoryRenames(base, ours, theirs, renames);
  const renamed = applyMergeRenames(base, located.ours, located.theirs, located.renames);
  const vacated = new Set([...renamed.vacated, ...located.vacated]);
  const paths = buildUnionPaths(renamed.base, renamed.ours, renamed.theirs, vacated);
  const sidePaths = withLocated(renamed.sidePaths, located.sidePaths);
  const pathConflicts = new Map<FilePath, PathConflictKind>([
    ...renamed.pathConflicts,
    ...[...located.fileLocations].map((path) => [path, 'file-location'] as const),
  ]);
  const sortedPaths = sortByPath([...paths], (p) => p);
  const heldAlike = destinationsHeldAlike(ours, theirs, located.renames);
  return { located, renamed, paths, sortedPaths, sidePaths, pathConflicts, heldAlike };
}

/** New paths both sides held alike before a rename's source joined them: ort takes our stage there as it stands. */
function destinationsHeldAlike(
  ours: FlatTree | undefined,
  theirs: FlatTree | undefined,
  renames: MergeRenames,
): ReadonlySet<FilePath> {
  const isHeldAlike = (path: FilePath): boolean => {
    const our = ours?.entries.get(path);
    const their = theirs?.entries.get(path);
    return our !== undefined && their !== undefined && entriesEqual(our, their);
  };
  const destinations = [...renames.ours, ...renames.theirs].map(({ newPath }) => newPath);
  return new Set(destinations.filter(isHeldAlike));
}

/** A side no rename brought to a path still held it where a directory rename found it. */
function withLocated(
  renamed: ReadonlyMap<FilePath, SidePaths>,
  located: ReadonlyMap<FilePath, SidePaths>,
): ReadonlyMap<FilePath, SidePaths> {
  const all = new Map(located);
  for (const [path, held] of renamed) {
    const from = located.get(path) ?? held;
    all.set(path, {
      base: held.base,
      ours: held.ours === path ? from.ours : held.ours,
      theirs: held.theirs === path ? from.theirs : held.theirs,
    });
  }
  return all;
}

/** ort's `unique_path` avoids directories as well as files; most merges move nothing aside and never ask. */
function reservedNames(paths: ReadonlySet<FilePath>): PathScope['reserved'] {
  let names: Set<FilePath> | undefined;
  return () => {
    names ??= new Set([...paths, ...directoriesAbove(paths)] as FilePath[]);
    return names;
  };
}

function pathScope(
  plan: TreeMergePlan,
  options: Pick<PathScope, 'labels' | 'variant' | 'blobUnchanged'>,
): PathScope {
  const { sidePaths } = plan;
  const { forced } = plan.renamed;
  // ort renormalizes only a path no conflict marks, and then deletes a side it finds unchanged.
  const keepsUnchanged = (path: FilePath): boolean =>
    sidePaths.has(path) && (options.blobUnchanged === undefined || plan.pathConflicts.has(path));
  return {
    ...options,
    reserved: reservedNames(plan.paths),
    movedBases: sidePaths,
    keepsUnchanged,
    blockers: directoryBlockers(
      plan.sortedPaths.map((path) => [path, entriesAt(plan.renamed, path)]),
      (path) => keepsUnchanged(path) || forced.get(path)?.type === 'rename-delete',
    ),
  };
}

/** The path's base, ours and theirs entries, in that order. */
function entriesAt(renamed: RenamedMergeInput, path: FilePath): PathEntries {
  return [
    renamed.base?.entries.get(path),
    renamed.ours?.entries.get(path),
    renamed.theirs?.entries.get(path),
  ];
}

/** A forced conflict goes through the same directory check as any other path. */
function besideDirectory(conflict: MergeConflict, scope: PathScope): MergeOutcome {
  const { path, ourId, theirId, baseId } = conflict;
  if (ourId === undefined && theirId === undefined) {
    return scope.blockers.our.has(path)
      ? { status: 'resolved-deleted', path }
      : conflictOutcome(conflict);
  }
  const which = ourId === undefined ? 'their' : 'our';
  if (!scope.blockers[which].has(path)) return conflictOutcome(conflict);
  const moved = movedAside(path, which, scope);
  return conflictOutcome({
    ...conflict,
    type: 'file-directory',
    ...(baseId === undefined ? {} : { basePath: moved }),
    [`${which}Path`]: moved,
  });
}

/** A rename's pair of files that a directory the other side brought keeps from sharing a path. */
interface BlockedPair {
  readonly which: MergeSide;
  readonly sidePaths: SidePaths;
  readonly entries: PathEntries;
}

/** Two files can only meet a directory at one path through a rename, which records the side paths. */
function blockedPair(
  path: FilePath,
  entries: PathEntries,
  plan: TreeMergePlan,
  scope: PathScope,
): BlockedPair | undefined {
  const renamed = plan.renamed.sidePaths.get(path);
  const isPair = entries[1] !== undefined && entries[2] !== undefined;
  if (renamed === undefined || !isPair || !scope.blockers.our.has(path)) return undefined;
  const which = renamed.theirs === path ? 'their' : 'our';
  return { which, sidePaths: plan.sidePaths.get(path) as SidePaths, entries };
}

/** The file stages at its side with the settled blob; merged bytes the domain cannot name ride along. */
function stagedAside(
  path: FilePath,
  { which, entries }: BlockedPair,
  moved: FilePath,
  settled: MergeOutcome,
): ReadonlyArray<MergeOutcome> {
  if (!isSettledFile(settled)) return [{ status: 'resolved-deleted', path }, settled];
  const held = entries[which === 'our' ? 1 : 2] as FlatTreeEntry;
  const { mergedId = held.id, ...bytes } = settledContent(settled);
  return [
    conflictOutcome({
      type: 'file-directory',
      path,
      ...sideIdsAt(which, { id: mergedId, mode: settled.mode }),
      [`${which}Path`]: moved,
      ...bytes,
    }),
  ];
}

/** ort settles a file a directory blocks at `<path>~<label>`; merged clean, only the file side's stage stands. */
async function resolveBlockedPair(
  path: FilePath,
  pair: BlockedPair,
  contentMerger: ContentMerger,
  scope: PathScope,
): Promise<ReadonlyArray<MergeOutcome>> {
  const { which, sidePaths, entries } = pair;
  const moved = movedAside(path, which, scope);
  const merger: ContentMerger = (ctx, base, ours, theirs) =>
    contentMerger({ ...ctx, sidePaths }, base, ours, theirs);
  const settled = await resolvePath(moved, ...entries, merger, {
    ...scope,
    movedBases: { has: () => true },
  });
  return stagedAside(path, pair, moved, settled);
}

/** One outcome for a path, two where a file that stepped aside stays in conflict. */
type PathOutcomes = MergeOutcome | ReadonlyArray<MergeOutcome>;

const isSeveral = (outcomes: PathOutcomes): outcomes is ReadonlyArray<MergeOutcome> =>
  Array.isArray(outcomes);

/** The outcomes of one path: a forced conflict stands in for its own resolution. */
function outcomesAt(
  path: FilePath,
  plan: TreeMergePlan,
  forcedConflicts: ReadonlyMap<FilePath, MergeConflict>,
  merger: ContentMerger,
  scope: PathScope,
): PathOutcomes | Promise<PathOutcomes> {
  const forced = forcedConflicts.get(path);
  if (forced !== undefined) return besideDirectory(forced, scope);
  const entries = entriesAt(plan.renamed, path);
  const pair = blockedPair(path, entries, plan, scope);
  if (pair !== undefined) return resolveBlockedPair(path, pair, merger, scope);
  const [base, our, their] = entries;
  const opposite = plan.heldAlike.has(path) ? our : their;
  const outcome = resolvePath(path, base, our, opposite, merger, scope);
  const pathConflict = plan.pathConflicts.get(path);
  if (pathConflict === undefined) return outcome;
  const mark = (settled: MergeOutcome) => asPathConflict(pathConflict, settled, path, entries);
  return outcome instanceof Promise ? outcome.then(mark) : mark(outcome);
}

/** Resolve every path in order, awaiting only the ones that read a blob. */
async function resolvePaths(
  plan: TreeMergePlan,
  forcedConflicts: ReadonlyMap<FilePath, MergeConflict>,
  merger: ContentMerger,
  scope: PathScope,
): Promise<MergeOutcome[]> {
  const outcomes: MergeOutcome[] = [];
  for (const path of plan.sortedPaths) {
    const found = outcomesAt(path, plan, forcedConflicts, merger, scope);
    const settled = found instanceof Promise ? await found : found;
    if (isSeveral(settled)) outcomes.push(...settled);
    else outcomes.push(settled);
  }
  return outcomes;
}
