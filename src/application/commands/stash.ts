/**
 * `stash` porcelain — save the working tree + index onto the `refs/stash`
 * stack and restore it later, faithful to `git stash`. The saved W/I/U commit
 * trio, the reflog stack, and the post-push clean working tree read back
 * identically to canonical git.
 *
 * @writes
 *   surface: stash
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 */
import {
  noInitialCommit,
  pathspecBeyondSymlink,
  stashApplyWouldOverwrite,
  stashIndexConflict,
  stashUntrackedNotRestored,
  type UntrackedNotRestored,
  type WouldOverwriteClasses,
  workingTreeDirty,
  workingTreeFileTooLarge,
} from '../../domain/commands/error.js';
import type { DiffChange } from '../../domain/diff/diff-change.js';
import type { EscapedFlatTree } from '../../domain/diff/flat-tree.js';
import { isGitlink } from '../../domain/diff/index.js';
import { diffIndexAgainstTreeKeyed } from '../../domain/diff/index-diff.js';
import { sortByPath } from '../../domain/diff/path-compare.js';
import type { EolSettings } from '../../domain/eol/crlf-action.js';
import type { EolNotice } from '../../domain/eol/crlf-conversion.js';
import { TsgitError } from '../../domain/error.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPath,
  indexPathKey,
  indexPathOfEscaped,
  keyOfPath,
  pathBytesOf,
} from '../../domain/git-index/index-path-key.js';
import type { StatCheck } from '../../domain/git-index/stat-check.js';
import { type ConflictType, STASH_LABELS } from '../../domain/merge/index.js';
import { subjectLine } from '../../domain/objects/commit-message.js';
import { commitText } from '../../domain/objects/commit-text.js';
import { compareBytes, encodeEscaped, hasEscapedBytes } from '../../domain/objects/encoding.js';
import { invalidCommit, unexpectedObjectType } from '../../domain/objects/error.js';
import {
  type ExecutableBitTrust,
  type FileMode,
  indexModeFromStat,
} from '../../domain/objects/file-mode.js';
import type { AuthorIdentity, FilePath, ObjectId } from '../../domain/objects/index.js';
import { emptyTreeOid } from '../../domain/objects/object-id.js';
import { asciiLower } from '../../domain/pretty/ascii.js';
import type { Context } from '../../ports/context.js';
import type { FileStat } from '../../ports/file-system.js';
import { abbreviateObjectId } from '../primitives/abbreviate-object-id.js';
import {
  type ApplyMergeResult,
  applyMergeToWorktree,
} from '../primitives/apply-merge-to-worktree.js';
import { buildIndexFromTree } from '../primitives/build-index-from-tree.js';
import {
  type ComparisonScope,
  compareAndRefresh,
  isTrusted,
  type RefreshedComparison,
  scopeOf,
  type WorkingTreeComparison,
} from '../primitives/compare-working-tree-entry.js';
import { readConfig, readPromisorRemoteNames } from '../primitives/config-read.js';
import { createCommit } from '../primitives/create-commit.js';
import { flattenEscapedTree } from '../primitives/flatten-tree.js';
import { hasObject } from '../primitives/has-object.js';
import { hashBlob } from '../primitives/hash-blob.js';
import {
  admitWrite,
  type CleanOrder,
  configuresFilterDriver,
  firstFailureOrValues,
  inIndexOrder,
  type OrderSpan,
  settleInCleanTurn,
  withCleanOrder,
} from '../primitives/internal/clean-order.js';
import { boundedMapFor, limiterFor } from '../primitives/internal/concurrency.js';
import { convertToGit } from '../primitives/internal/convert-blob.js';
import {
  assertDiffConfigValid,
  assertOperationalRepositoryWithDiffConfig,
} from '../primitives/internal/diff-config-gate.js';
import { lstatIfReachable } from '../primitives/internal/fs-probes.js';
import type { IndexLock } from '../primitives/internal/index-lock.js';
import { indexPathRulesOf } from '../primitives/internal/index-path-rules.js';
import { joinPath } from '../primitives/internal/join-working-tree-path.js';
import { lazily } from '../primitives/internal/lazily.js';
import { forgetAfterLink } from '../primitives/internal/link-first-wave.js';
import { pathIsOccupied } from '../primitives/internal/path-occupied.js';
import {
  parentDirectory,
  pruneDirectoriesFrom,
  survivingDirectoriesOf,
} from '../primitives/internal/prune-emptied-directories.js';
import {
  type AttributeProvider,
  attributeBlobLookup,
  buildAttributeProvider,
  buildCheckinAttributeProvider,
} from '../primitives/internal/read-gitattributes.js';
import { assertRepoSettingsValid } from '../primitives/internal/repo-settings-gate.js';
import { type HeadState, readHeadRaw, requireWorkTree } from '../primitives/internal/repo-state.js';
import type { IsVerified } from '../primitives/internal/smudge-racily-clean.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../primitives/internal/symlinked-leading-path.js';
import { stage0Entry } from '../primitives/internal/synthetic-index-entry.js';
import {
  createWorkingTreeWriter,
  type WorkingTreeWriter,
} from '../primitives/internal/write-converted-entry.js';
import { removeWorkingTreeFile } from '../primitives/internal/write-working-tree-file.js';
import { materializeTreeJudging } from '../primitives/materialize-tree.js';
import { readBlob } from '../primitives/read-blob.js';
import { readExecutableBitTrust } from '../primitives/read-executable-bit-trust.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { loadSparseMatcher } from '../primitives/read-sparse-checkout.js';
import { readStatCheck } from '../primitives/read-stat-check.js';
import { resolveReflogIdentity } from '../primitives/reflog-identity.js';
import { readEolSettings, resolveConversion } from '../primitives/resolve-conversion.js';
import { resolveRef } from '../primitives/resolve-ref.js';
import { runInformationalHook } from '../primitives/run-hook.js';
import {
  dropStashEntry,
  pushStashRef,
  readStashStack,
  resolveStashEntry,
  type StashDropResult,
  type StashStackEntry,
} from '../primitives/stash-ref.js';
import { synthesizeTreeFromIndex } from '../primitives/synthesize-tree-from-index.js';
import { MAX_WORKING_TREE_BLOB_BYTES, type WalkIgnorePredicate } from '../primitives/types.js';
import { walkWorkingTreeReporting } from '../primitives/walk-working-tree.js';
import { buildRepoIgnorePredicate } from './internal/build-ignore-evaluator.js';
import { checkOutSkippedChanges } from './internal/check-out-skipped-changes.js';
import { assertGitlinkRowsReadable } from './internal/clean-work-tree.js';
import { narrowedToFirstPath } from './internal/first-blocking-path.js';
import { acquireIndexLock } from './internal/index-update.js';
import { refuseIntentToAddInWorkTree } from './internal/intent-to-add-gate.js';
import { takeMergeAutostash } from './internal/merge-autostash.js';
import { FILE_FLAG } from './internal/post-checkout.js';
import {
  commitIfRefreshed,
  refreshAndWriteIndex,
  refreshedIndex,
} from './internal/refresh-index.js';
import { toConflictList } from './internal/replay-sequence.js';
import { recordResetRefs } from './internal/reset-refs.js';
import { judgeStagedPatch } from './internal/staged-patch.js';
import {
  indexMessage,
  onMessage,
  stashBranchLabel,
  untrackedMessage,
  wipMessage,
} from './internal/stash-message.js';
import {
  refuseDroppedRaw,
  refuseReplacedRaw,
  refuseUntrackedRaw,
} from './internal/stash-raw-names.js';
import { rejectUnmergedIndex } from './internal/unmerged-index.js';
import { unstageChangesUnlessNew } from './internal/unstage-changes-unless-new.js';

export type { ConflictType } from '../../domain/merge/index.js';

export interface StashPushInput {
  readonly message?: string;
  readonly includeUntracked?: boolean;
  readonly keepIndex?: boolean;
}

export type StashPushResult =
  | {
      readonly kind: 'saved';
      readonly stash: ObjectId;
      readonly message: string;
      readonly eolNotices: ReadonlyArray<EolNotice>;
    }
  | { readonly kind: 'no-local-changes' };

const REASON_NOT_A_STASH_COMMIT = 'ref does not point at a stash commit';

interface BaseState {
  readonly b: ObjectId;
  readonly bTree: ObjectId;
  readonly branchRef: string | undefined;
  readonly subject: string;
  /** Sized before the snapshot writes any object, so none of those can lengthen it. */
  readonly abbrev: string;
}

const commitTreeOf = async (ctx: Context, commitId: ObjectId): Promise<ObjectId> => {
  const obj = await readObject(ctx, commitId);
  if (obj.type !== 'commit') throw unexpectedObjectType('commit', obj.type, commitId);
  return obj.data.tree;
};

/** Resolve HEAD to its commit oid, or refuse on an unborn branch. */
const resolveHeadCommit = async (ctx: Context, head: HeadState): Promise<ObjectId> => {
  if (head.kind === 'direct') return head.id;
  try {
    return await resolveRef(ctx, head.target);
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'REF_NOT_FOUND') throw noInitialCommit();
    throw err;
  }
};

/** Resolve HEAD to the base commit's id, tree, branch label, and subject (one read). */
const resolveBase = async (ctx: Context, head: HeadState): Promise<BaseState> => {
  const b = await resolveHeadCommit(ctx, head);
  const obj = await readObject(ctx, b);
  if (obj.type !== 'commit') throw unexpectedObjectType('commit', obj.type, b);
  return {
    b,
    bTree: obj.data.tree,
    branchRef: head.kind === 'symbolic' ? head.target : undefined,
    subject: subjectLine(commitText(obj.data).message),
    abbrev: await abbreviateObjectId(ctx, b),
  };
};

/** What converts a path on its way into the repository: its attributes and the eol settings. */
interface ConversionScope {
  readonly provider: AttributeProvider;
  readonly settings: EolSettings;
  readonly executableBit: ExecutableBitTrust;
  readonly statCheck: StatCheck;
}

interface HashedFile {
  readonly id: ObjectId;
  readonly mode: FileMode;
  readonly notice?: EolNotice;
}

const buildConversionScope = async (ctx: Context): Promise<ConversionScope> => ({
  provider: await buildCheckinAttributeProvider(ctx),
  settings: await readEolSettings(ctx),
  executableBit: await readExecutableBitTrust(ctx),
  statCheck: await readStatCheck(ctx),
});

/** The blob bytes git stores for a work-tree file: symlink targets verbatim, files cleaned. */
const cleanedContent = async (
  ctx: Context,
  abs: string,
  request: HashRequest,
): Promise<{ readonly bytes: Uint8Array; readonly notice?: EolNotice }> => {
  const { path, stat, scope, indexBlob } = request;
  // The cap binds the raw file: conversion must not run on bytes add would refuse.
  if (stat.size > MAX_WORKING_TREE_BLOB_BYTES) {
    throw workingTreeFileTooLarge(path, stat.size, MAX_WORKING_TREE_BLOB_BYTES);
  }
  if (stat.isSymbolicLink) return { bytes: encodeEscaped(await ctx.fs.readlink(abs)) };
  const conversion = await resolveConversion(ctx, scope.provider, path, scope.settings, {
    eagerSectionValidation: true,
  });
  return convertToGit(ctx, {
    path,
    bytes: await ctx.fs.read(abs),
    conversion,
    route: 'write',
    settings: scope.settings,
    ...(indexBlob !== undefined && { indexBlob }),
  });
};

interface HashRequest {
  readonly path: FilePath;
  readonly stat: FileStat;
  readonly scope: ConversionScope;
  /** The stage-0 blob, for git's index-CRLF rule; absent for untracked files. */
  readonly indexBlob?: ObjectId;
  /** The stage-0 entry's mode, git's donor; absent for HEAD-only and untracked files. */
  readonly indexMode?: FileMode;
}

const hashFileAt = async (
  ctx: Context,
  workDir: string,
  request: HashRequest,
): Promise<HashedFile> => {
  await admitWrite(ctx, request.path);
  const { bytes, notice } = await cleanedContent(ctx, joinPath(workDir, request.path), request);
  const id = await hashBlob(ctx, bytes, { write: true });
  const mode = indexModeFromStat(request.stat, request.indexMode, request.scope.executableBit);
  return notice === undefined ? { id, mode } : { id, mode, notice };
};

interface WorkingTreeProjection {
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly eolNotices: ReadonlyArray<EolNotice>;
}

/**
 * A work-tree comparison, or `occluded`: a directory hides the file, so the index entry rides on
 * and the path still counts as changed; or `beyond-symlink`: the path lies past a symlink, which
 * git refuses only once it has written the index commit.
 */
type SnapshotState = WorkingTreeComparison | 'occluded' | 'beyond-symlink';

/** An index entry measured against its work-tree file. */
interface IndexedEntry {
  readonly kind: 'indexed';
  readonly entry: IndexEntry;
  readonly state: SnapshotState;
  /** The entry carrying its work file's stat, when only the stat data had drifted. */
  readonly refreshed?: IndexEntry;
}

/** A path HEAD holds and the index lost, still standing in the work tree: git snapshots it from disk. */
interface HeadOnlyEntry {
  readonly kind: 'head-only';
  readonly entry: IndexEntry;
  readonly state: 'modified';
}

type TrackedEntry = IndexedEntry | HeadOnlyEntry;

/** What the snapshot weighs each path against: HEAD's paths and the shared leading-path memo. */
interface SnapshotScope {
  /** `undefined` when the index tree is HEAD's: every index path is then HEAD's and none is lost. */
  readonly head: EscapedFlatTree | undefined;
  readonly provider: AttributeProvider;
  readonly indexMtime: GitIndex['indexMtime'];
  readonly scanner: LeadingPathScanner;
  readonly executableBit: ExecutableBitTrust;
  readonly statCheck: StatCheck;
}

const statReachable = (ctx: Context, path: FilePath): Promise<FileStat | undefined> =>
  // Stryker disable next-line StringLiteral: equivalent — the operation names only the bare-repo refusal, and every caller already passed requireWorkTree on this same immutable layout.
  lstatIfReachable(ctx.fs, joinPath(requireWorkTree(ctx, 'stash'), path));

const isDirectoryAt = async (ctx: Context, path: FilePath): Promise<boolean> =>
  (await statReachable(ctx, path))?.isDirectory === true;

/**
 * git keeps the index entry for a path its work tree cannot answer for: a directory standing
 * there, or — for an index-only path — nothing reachable at all.
 */
const snapshotState = (
  { indexed }: { readonly indexed: boolean },
  { delta, directoryInPlace }: RefreshedComparison,
): SnapshotState => {
  if (directoryInPlace === true) return 'occluded';
  if (delta.status === 'absent') return indexed ? 'absent' : 'unchanged';
  return delta.status;
};

/**
 * git stashes with --ignore-submodules, which skips a submodule checkout's own changes only: a
 * file, a symlink or nothing at a gitlink's path is snapshotted, though no change by itself. A
 * lossy name has no string path to stat, so its gitlink keeps the index id.
 */
const ridesOnIndexId = async (ctx: Context, entry: IndexEntry): Promise<boolean> =>
  isGitlink(entry.mode) &&
  (entry.pathBytes !== undefined || (await isDirectoryAt(ctx, entry.path)));

// git lists only the paths HEAD and the index share, and its add_to_index dies beyond a symlink;
// an armed assume-unchanged entry is never looked at, so it never gets that far.
const isBeyondSymlink = async (
  entry: IndexEntry,
  scope: SnapshotScope,
  comparisonScope: ComparisonScope,
): Promise<boolean> =>
  !isTrusted(entry, comparisonScope) && (await scope.scanner.hasSymlinkedLeadingPath(entry.path));

const measuredEntry = (
  entry: IndexEntry,
  indexed: boolean,
  comparison: RefreshedComparison,
): IndexedEntry => ({
  kind: 'indexed',
  entry,
  state: snapshotState({ indexed }, comparison),
  ...(comparison.refreshed === undefined ? {} : { refreshed: comparison.refreshed }),
});

/** One entry against its work-tree file; a conflicted stage is not a tracked file to compare. */
const classifyEntry = async (
  ctx: Context,
  entry: IndexEntry,
  scope: SnapshotScope,
): Promise<TrackedEntry | undefined> => {
  // Stryker disable next-line ConditionalExpression: equivalent — a non-conflicted index (the only state stash push reaches) carries no stage!=0 entries, so this skip is never taken; the `if(true)` variant that drops every entry is killed by the W-tree-content tests.
  if (entry.flags.stage !== 0) return undefined;
  // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent — a non-sparse index has no skip-worktree entries, so this verbatim-keep branch is never taken; the `if(true)` variant (keep stale id instead of re-hashing) is killed by the modified-content tests.
  if (entry.flags.skipWorktree) return { kind: 'indexed', entry, state: 'unchanged' };
  if (await ridesOnIndexId(ctx, entry)) return { kind: 'indexed', entry, state: 'unchanged' };
  const indexed = scope.head === undefined || scope.head.entries.has(escapedPathOf(entry));
  const comparisonScope = {
    ...scopeOf(scope.provider, scope.indexMtime, scope.scanner),
    executableBit: scope.executableBit,
    statCheck: scope.statCheck,
  };
  if (indexed && (await isBeyondSymlink(entry, scope, comparisonScope))) {
    return { kind: 'indexed', entry, state: 'beyond-symlink' };
  }
  return measuredEntry(entry, indexed, await compareAndRefresh(ctx, entry, comparisonScope));
};

/** A HEAD path the index lost: recorded from the work tree where a file or link stands, else not at all. */
const classifyHeadOnly = async (
  ctx: Context,
  path: FilePath,
  head: EscapedFlatTree,
  scanner: LeadingPathScanner,
): Promise<TrackedEntry | undefined> => {
  const headEntry = head.entries.get(path);
  // A lossy name has no string path to stat; a gitlink's checkout directory is skipped below.
  if (headEntry === undefined || hasEscapedBytes(path)) return undefined;
  if (await scanner.hasSymlinkedLeadingPath(path)) throw pathspecBeyondSymlink(path);
  const stat = await statReachable(ctx, path);
  if (stat === undefined || stat.isDirectory) return undefined;
  return {
    kind: 'head-only',
    entry: stage0Entry(path, headEntry.id, headEntry.mode),
    state: 'modified',
  };
};

const headOnlyPaths = (head: EscapedFlatTree, index: GitIndex): ReadonlyArray<FilePath> => {
  const indexed = new Set(index.entries.map(indexPathKey));
  return [...head.entries.keys()].filter((path) => !indexed.has(keyOfPath(path)));
};

const differsFromBase = (scope: SnapshotScope, entry: IndexEntry): boolean => {
  if (scope.head === undefined) return false;
  const base = scope.head.entries.get(escapedPathOf(entry));
  return base?.id !== entry.id || base.mode !== entry.mode;
};

const isSameGitlinkInBase = (scope: SnapshotScope, entry: IndexEntry): boolean =>
  isGitlink(entry.mode) && !differsFromBase(scope, entry);

const isListedChange = (scope: SnapshotScope, { entry, state }: TrackedEntry): boolean =>
  !isGitlink(entry.mode) && (state !== 'unchanged' || differsFromBase(scope, entry));

/** The smallest path of git's work-tree diff in index byte order; git never lists a gitlink of its own accord. */
const firstListedPath = (
  scope: SnapshotScope,
  index: GitIndex,
  tracked: ReadonlyArray<TrackedEntry>,
): Uint8Array | undefined => {
  const lost = scope.head === undefined ? [] : headOnlyPaths(scope.head, index);
  const lostFiles = lost.filter((path) => {
    const mode = scope.head?.entries.get(path)?.mode;
    return mode !== undefined && !isGitlink(mode);
  });
  const listed = tracked
    .filter((entry) => isListedChange(scope, entry))
    .map(({ entry }) => pathBytesOf(entry));
  return [...listed, ...lostFiles.map(encodeEscaped)].sort(compareBytes)[0];
};

const OCCUPIED_STATES: ReadonlySet<SnapshotState> = new Set([
  'modified',
  'type-changed',
  'mode-changed',
]);

/**
 * git's `stash push` leaves a gitlink HEAD already holds, with a file or symlink standing in its
 * place, out of the working-tree diff while it sorts before every other changed path; behind any
 * such path the occupant is recorded (verified on git 2.55.0 and 2.56.0).
 */
const keepLeadingGitlinks = (
  tracked: ReadonlyArray<TrackedEntry>,
  scope: SnapshotScope,
  index: GitIndex,
): ReadonlyArray<TrackedEntry> => {
  const lead = firstListedPath(scope, index, tracked);
  const rides = (candidate: TrackedEntry): candidate is IndexedEntry =>
    candidate.kind === 'indexed' &&
    OCCUPIED_STATES.has(candidate.state) &&
    isSameGitlinkInBase(scope, candidate.entry) &&
    // Stryker disable next-line EqualityOperator: equivalent — the lead is a non-gitlink or lost path, never the candidate's own, so the bytes never compare equal
    (lead === undefined || compareBytes(pathBytesOf(candidate.entry), lead) < 0);
  return tracked.map((candidate) =>
    rides(candidate) ? { ...candidate, state: 'unchanged' as const } : candidate,
  );
};

/**
 * Compare every stage-0 entry with its work-tree file, without hashing anything for the stash,
 * then add the HEAD paths the index lost. The comparisons fan out through the `ioBound` bucket;
 * a clean driver, when one is configured, still hears the paths in index order.
 */
const classifyTracked = async (
  ctx: Context,
  index: GitIndex,
  { provider, executableBit, statCheck }: ConversionScope,
  head: EscapedFlatTree | undefined,
): Promise<ReadonlyArray<TrackedEntry>> => {
  const scanner = createLeadingPathScanner(ctx);
  const scope: SnapshotScope = {
    head,
    provider,
    indexMtime: index.indexMtime,
    scanner,
    executableBit,
    statCheck,
  };
  const classify = (order?: CleanOrder) =>
    boundedMapFor(ctx, 'ioBound', index.entries, async (entry) => {
      try {
        return await classifyEntry(ctx, entry, scope);
      } finally {
        order?.release(entry.path);
      }
    });
  const classified = (await configuresFilterDriver(ctx))
    ? await inIndexOrder(ctx, index.entries, classify)
    : await classify();
  const headOnly =
    head === undefined
      ? []
      : await boundedMapFor(ctx, 'ioBound', headOnlyPaths(head, index), (path) =>
          classifyHeadOnly(ctx, path, head, scanner),
        );
  const tracked = [...classified, ...headOnly].filter((entry) => entry !== undefined);
  return keepLeadingGitlinks(tracked, scope, index);
};

/**
 * Runs `task` over `items` through the `ioBound` pool, a clean driver hearing the paths in
 * input order however the reads race. Every task settles, then the earliest failure in input
 * order is rethrown: no later path is converted or written once an earlier one refused.
 */
const inInputOrder = async <T, R>(
  ctx: Context,
  scope: ConversionScope,
  items: ReadonlyArray<{ readonly path: FilePath; readonly item: T }>,
  task: (item: T) => Promise<R>,
): Promise<R[]> => {
  // git converts and writes one path at a time, dying at the first loss, under safecrlf=true.
  const span: OrderSpan = scope.settings.safeCrlf === true ? 'write' : 'clean';
  const settled = await withCleanOrder(
    ctx,
    (order) => {
      const limiter = limiterFor(ctx, 'ioBound');
      for (const { path } of items) order.enlist(path);
      return Promise.all(
        items.map(({ path, item }) => settleInCleanTurn(limiter, order, path, () => task(item))),
      );
    },
    span,
  );
  return firstFailureOrValues(settled);
};

interface Hashed {
  readonly entry: IndexEntry | undefined;
  readonly notice: EolNotice | undefined;
}

const projectEntry = async (
  ctx: Context,
  workDir: string,
  scope: ConversionScope,
  tracked: TrackedEntry,
): Promise<Hashed> => {
  const { entry, state } = tracked;
  if (state === 'absent') return { entry: undefined, notice: undefined };
  if (state === 'unchanged' || state === 'occluded') return { entry, notice: undefined };
  const stat = await ctx.fs.lstat(joinPath(workDir, entry.path));
  // A HEAD-only path has no index blob: git's index-CRLF rule finds nothing to consult.
  const { id, mode, notice } = await hashFileAt(ctx, workDir, {
    path: entry.path,
    stat,
    scope,
    ...(tracked.kind === 'indexed' && { indexBlob: entry.id, indexMode: entry.mode }),
  });
  return { entry: stage0Entry(entry.path, id, mode), notice };
};

/** Project the classified entries onto their working-tree content (the W tree). */
const projectWorkingTree = async (
  ctx: Context,
  workDir: string,
  tracked: ReadonlyArray<TrackedEntry>,
  scope: ConversionScope,
): Promise<WorkingTreeProjection> => {
  const beyond = tracked.findIndex(({ state }) => state === 'beyond-symlink');
  const reachable = beyond === -1 ? tracked : tracked.slice(0, beyond);
  const items = reachable.map((t) => ({ path: t.entry.path, item: t }));
  const projected = await inInputOrder(ctx, scope, items, (t) =>
    projectEntry(ctx, workDir, scope, t),
  );
  // git's add_to_index dies at the path beyond a symlink: later paths are never hashed.
  const blocked = tracked[beyond];
  if (blocked !== undefined) throw pathspecBeyondSymlink(blocked.entry.path);
  return assembled(projected);
};

const assembled = (hashed: ReadonlyArray<Hashed>): WorkingTreeProjection => ({
  entries: hashed.flatMap(({ entry }) => (entry === undefined ? [] : [entry])),
  eolNotices: hashed.flatMap(({ notice }) => (notice === undefined ? [] : [notice])),
});

interface UntrackedProjection {
  readonly paths: ReadonlyArray<FilePath>;
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly eolNotices: ReadonlyArray<EolNotice>;
}

interface UntrackedFile {
  readonly path: FilePath;
  readonly stat: FileStat;
}

/** What `stash push` found to save, before any object is written for it. */
interface LocalChanges {
  readonly iTree: ObjectId;
  /** The index as read, which the snapshot writes back refreshed. */
  readonly index: GitIndex;
  /** Whether the index differs from the base tree anywhere but at gitlinks, which stash ignores. */
  readonly stagedBeyondGitlinks: boolean;
  readonly indexEntries: ReadonlyArray<IndexEntry>;
  /** HEAD's paths, `undefined` when the index tree is HEAD's. */
  readonly head: EscapedFlatTree | undefined;
  /** Where the index differs from the base tree, gitlinks included: git rebuilds those directories. */
  readonly stagedPaths: ReadonlyArray<FilePath>;
  readonly scope: ConversionScope;
  readonly tracked: ReadonlyArray<TrackedEntry>;
  readonly untrackedFiles: ReadonlyArray<UntrackedFile>;
  /** Untracked directories holding no file: git's `clean -d` removes them, yet they never count as a change. */
  readonly untrackedEmptyDirectories: ReadonlyArray<FilePath>;
}

const countsAsLocalChange = (change: DiffChange): boolean => {
  switch (change.type) {
    case 'add':
      return !isGitlink(change.newMode);
    case 'delete':
      return !isGitlink(change.oldMode);
    case 'modify':
      return !isGitlink(change.newMode);
    default:
      return true;
  }
};

const stagedChangesOf = (
  index: GitIndex,
  head: EscapedFlatTree | undefined,
): ReadonlyArray<DiffChange> =>
  head === undefined ? [] : diffIndexAgainstTreeKeyed(index, head).changes;

const changedPathOf = (change: DiffChange): FilePath => {
  if (change.type === 'delete') return change.oldPath;
  return 'newPath' in change ? change.newPath : change.path;
};

const findLocalChanges = async (
  ctx: Context,
  base: BaseState,
  untracked: UntrackedListing = NO_UNTRACKED,
): Promise<LocalChanges> => {
  const index = await readIndex(ctx);
  const scope = await buildConversionScope(ctx);
  const iTree = await synthesizeTreeFromIndex(ctx, index.entries);
  const head = iTree === base.bTree ? undefined : await flattenEscapedTree(ctx, base.bTree);
  const tracked = await classifyTracked(ctx, index, scope, head);
  const staged = stagedChangesOf(index, head);
  return {
    iTree,
    index,
    stagedBeyondGitlinks: staged.some(countsAsLocalChange),
    indexEntries: index.entries,
    head,
    stagedPaths: staged.map(changedPathOf),
    scope,
    tracked,
    untrackedFiles: untracked.files,
    untrackedEmptyDirectories: untracked.emptyDirectories,
  };
};

/** git's `--ignore-submodules` check drops every gitlink: it is snapshotted, yet not a change by itself. */
const countsAsChange = (tracked: TrackedEntry): boolean =>
  tracked.state !== 'unchanged' && !isGitlink(tracked.entry.mode);

const hasLocalChanges = (found: LocalChanges): boolean =>
  found.stagedBeyondGitlinks ||
  found.tracked.some(countsAsChange) ||
  found.untrackedFiles.length > 0;

interface UntrackedListing {
  readonly files: ReadonlyArray<UntrackedFile>;
  readonly emptyDirectories: ReadonlyArray<FilePath>;
}

const NO_UNTRACKED: UntrackedListing = { files: [], emptyDirectories: [] };

const isIndexGitlink = (entry: IndexEntry): boolean => isGitlink(entry.mode);

const sameCase = (key: string): string => key;

// A gitlink's directory is the submodule's checkout: its content is never the superproject's
// untracked data. Under core.ignorecase git's directory_exists_in_index_icase matches it case-blind.
const gitlinkPrunedIgnore = (
  index: GitIndex,
  repoIgnore: WalkIgnorePredicate,
  fold: (key: string) => string,
): WalkIgnorePredicate => {
  const gitlinks = new Set(index.entries.filter(isIndexGitlink).map((e) => fold(indexPathKey(e))));
  return (path, isDirectory) =>
    (isDirectory && gitlinks.has(fold(keyOfPath(path)))) || repoIgnore(path, isDirectory);
};

/** Refuses a name the stash cannot hold, so it runs before anything is written. */
const listUntracked = async (
  ctx: Context,
  workDir: string,
  index: GitIndex,
): Promise<UntrackedListing> => {
  const tracked = new Set(index.entries.map(indexPathKey));
  const fold = (await readConfig(ctx)).core?.ignoreCase === true ? asciiLower : sameCase;
  const ignore = gitlinkPrunedIgnore(index, await buildRepoIgnorePredicate(ctx, index), fold);
  const files: UntrackedFile[] = [];
  const emptyDirectories: FilePath[] = [];
  const rawPaths: FilePath[] = [];
  const reportEmpty = (directory: FilePath): void => {
    if (!tracked.has(keyOfPath(directory))) emptyDirectories.push(directory);
  };
  const reportRaw = (path: FilePath): void => {
    rawPaths.push(path);
  };
  const walk = walkWorkingTreeReporting(ctx, { ignore }, reportEmpty, reportRaw);
  for await (const { path, stat } of walk) {
    if (tracked.has(keyOfPath(path))) continue;
    files.push({ path, stat: await stat() });
  }
  await refuseUntrackedRaw(ctx, workDir, rawPaths, tracked);
  return { files, emptyDirectories };
};

const hashUntracked = async (
  ctx: Context,
  workDir: string,
  files: ReadonlyArray<UntrackedFile>,
  scope: ConversionScope,
): Promise<UntrackedProjection> => {
  const items = files.map((file) => ({ path: file.path, item: file }));
  const hashed = await inInputOrder(ctx, scope, items, async ({ path, stat }) => {
    const { id, mode, notice } = await hashFileAt(ctx, workDir, { path, stat, scope });
    return { entry: stage0Entry(path, id, mode), notice };
  });
  return { paths: files.map((file) => file.path), ...assembled(hashed) };
};

/**
 * `stash`'s own `prepare_repo_settings` prologue (git's `stash.c:2488`, top of
 * `cmd_stash`): the gate with the work-tree requirement ahead of the config
 * pass, then the repo-settings class, in THAT order — git's `NEED_WORK_TREE`
 * runs in `run_builtin` ahead of `cmd_stash` itself, so a bare repo's `stash
 * list` dies on the missing work tree, not the config.
 */
const gateStash = async (ctx: Context, operation: string): Promise<string> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'basic', workTree: operation });
  const workDir = requireWorkTree(ctx, operation);
  await assertRepoSettingsValid(ctx);
  return workDir;
};

export const stashPush = async (
  ctx: Context,
  opts: StashPushInput = {},
): Promise<StashPushResult> => {
  const workDir = await gateStash(ctx, 'stash');
  const untracked =
    opts.includeUntracked === true
      ? await listUntracked(ctx, workDir, await readIndex(ctx))
      : NO_UNTRACKED;
  await refreshAndWriteIndex(ctx);
  const saved = await stashAndReset(
    ctx,
    { workDir, opts, untracked },
    {
      afterSearch: (entries) => assertGitlinkRowsReadable(ctx, entries),
      record: (w) => pushStashRef(ctx, w.stash, w.message),
    },
  );
  if (saved.kind === 'saved') await finishStashReset(ctx, opts);
  return saved;
};

/**
 * git's child `reset --hard` of a push leaves the same ref tail as `reset --hard HEAD`; only
 * `--keep-index` re-checks the kept index out afterwards, which is what fires `post-checkout`.
 */
const finishStashReset = async (ctx: Context, opts: StashPushInput): Promise<void> => {
  const head = await resolveRef(ctx, 'HEAD');
  await recordResetRefs(ctx, head, 'HEAD');
  if (opts.keepIndex !== true) return;
  await runInformationalHook(ctx, 'post-checkout', { args: [head, head, FILE_FLAG] });
};

/** git's `stash create` then `reset --hard`: the local changes as an unrecorded stash.
 *  `beforeSnapshot` runs only once there is something to stash — where git spawns
 *  `stash create`, whose own config read can refuse. */
export const createAutostash = async (
  ctx: Context,
  beforeSnapshot: () => Promise<void> = NO_OP,
): Promise<ObjectId | undefined> => {
  const workDir = requireWorkTree(ctx, 'rebase');
  const result = await stashAndReset(
    ctx,
    { workDir, opts: { message: AUTOSTASH }, untracked: NO_UNTRACKED },
    {
      beforeSnapshot: async (entries) => {
        await beforeSnapshot();
        await assertGitlinkRowsReadable(ctx, entries);
      },
    },
  );
  return result.kind === 'saved' ? result.stash : undefined;
};

const AUTOSTASH = 'autostash';

const NO_OP = async (): Promise<void> => {};

/** What a stash run does around its snapshot: `afterSearch` once it has looked for local changes,
 *  `beforeSnapshot` once there is something to stash, `record` once the stash commits exist. */
interface SnapshotHooks {
  readonly afterSearch?: (index: ReadonlyArray<IndexEntry>) => Promise<void>;
  readonly beforeSnapshot?: (index: ReadonlyArray<IndexEntry>) => Promise<void>;
  readonly record?: (w: { readonly stash: ObjectId; readonly message: string }) => Promise<void>;
}

/** Snapshot the local changes into stash commits, `record` them, then reset the tree. */
const stashAndReset = async (
  ctx: Context,
  inputs: Omit<SnapshotInputs, 'base'>,
  hooks: SnapshotHooks,
): Promise<StashPushResult> => {
  const base = await resolveBase(ctx, await readHeadRaw(ctx));
  const lock = await acquireIndexLock(ctx);
  try {
    return await snapshotAndReset(ctx, lock, { ...inputs, base }, hooks);
  } finally {
    await lock.release();
  }
};

interface SnapshotInputs {
  readonly workDir: string;
  readonly opts: StashPushInput;
  readonly base: BaseState;
  readonly untracked: UntrackedListing;
}

const snapshotAndReset = async (
  ctx: Context,
  lock: IndexLock,
  { workDir, opts, base, untracked: listed }: SnapshotInputs,
  { afterSearch = NO_OP, beforeSnapshot = NO_OP, record = NO_OP }: SnapshotHooks,
): Promise<StashPushResult> => {
  const found = await findLocalChanges(ctx, base, listed);
  await afterSearch(found.indexEntries);
  if (!hasLocalChanges(found)) return { kind: 'no-local-changes' };
  await refuseReplacedRaw(ctx, workDir, found.indexEntries, found.head);
  await beforeSnapshot(found.indexEntries);
  const w = await createStashCommits(ctx, workDir, { base, found, opts });
  const { untracked, working } = w;
  await record(w);
  await resetAfterPush(ctx, lock, {
    workDir,
    base,
    iTree: found.iTree,
    untracked,
    emptyDirectories: found.untrackedEmptyDirectories,
    opts,
  });
  const eolNotices = [...untracked.eolNotices, ...working.eolNotices];
  return { kind: 'saved', stash: w.stash, message: w.message, eolNotices };
};

const refreshedOf = (tracked: ReadonlyArray<TrackedEntry>): ReadonlyArray<IndexEntry> =>
  tracked.flatMap((one) =>
    one.kind === 'indexed' && one.refreshed !== undefined ? [one.refreshed] : [],
  );

/** The paths the snapshot found unchanged, which the index write's racy smudge need not read again. */
const verifiedOf = (tracked: ReadonlyArray<TrackedEntry>): IsVerified => {
  const unchanged = new Set(
    tracked.flatMap((one) =>
      // Stryker disable next-line ArrayDeclaration: equivalent — no tracked path is named `Stryker was here`, so adding it verifies nothing
      one.kind === 'indexed' && one.state === 'unchanged' ? [one.entry.path] : [],
    ),
  );
  return (path) => unchanged.has(path);
};

/**
 * git's `stash create` as a merge runs it: the local changes as an unreachable WIP commit,
 * with no ref written and nothing reset. `undefined` when nothing differs from HEAD.
 */
export const snapshotLocalChanges = async (
  ctx: Context,
  workDir: string,
  identities: SnapshotIdentities,
): Promise<ObjectId | undefined> => {
  const base = await resolveBase(ctx, await readHeadRaw(ctx));
  const lock = await acquireIndexLock(ctx);
  try {
    const found = await findLocalChanges(ctx, base);
    const stash = hasLocalChanges(found)
      ? (await createStashCommits(ctx, workDir, { base, found, opts: {}, identities })).stash
      : undefined;
    await commitIfRefreshed(lock, found.index, {
      refreshed: refreshedOf(found.tracked),
      verified: verifiedOf(found.tracked),
    });
    return stash;
  } finally {
    await lock.release();
  }
};

/**
 * git's `stash apply --index` over a snapshot a merge took: the work-tree and staged changes
 * come back over a tree reset to the snapshot's base, which can only apply without conflict.
 */
export const restoreSnapshot = async (
  ctx: Context,
  workDir: string,
  snapshot: ObjectId,
): Promise<void> => {
  await applyStashCommit(ctx, workDir, snapshot, { restoreIndex: true });
};

interface CommitInputs {
  readonly base: BaseState;
  readonly found: LocalChanges;
  readonly opts: StashPushInput;
  readonly identities?: SnapshotIdentities;
}

interface StashWrite {
  readonly stash: ObjectId;
  readonly message: string;
  readonly working: WorkingTreeProjection;
  readonly untracked: UntrackedProjection;
}

/** Who signs the snapshot commits; `stash push` signs with the reflog identity instead. */
interface SnapshotIdentities {
  readonly author: AuthorIdentity;
  readonly committer: AuthorIdentity;
}

interface StashCommitWriter {
  readonly index: (tree: ObjectId) => Promise<ObjectId>;
  readonly untracked: (tree: ObjectId) => Promise<ObjectId>;
  readonly stash: (tree: ObjectId, parents: ReadonlyArray<ObjectId>) => Promise<ObjectId>;
  readonly stashMessage: string;
}

const reflogIdentities = async (ctx: Context): Promise<SnapshotIdentities> => {
  const identity = await resolveReflogIdentity(ctx);
  return { author: identity, committer: identity };
};

const stashCommitWriter = async (
  ctx: Context,
  base: BaseState,
  opts: StashPushInput,
  identities?: SnapshotIdentities,
): Promise<StashCommitWriter> => {
  const { author, committer } = identities ?? (await reflogIdentities(ctx));
  const branch = stashBranchLabel(base.branchRef);
  const { abbrev, subject } = base;
  const stashMessage =
    opts.message !== undefined
      ? onMessage(branch, opts.message)
      : wipMessage(branch, abbrev, subject);
  const mkCommit = (
    tree: ObjectId,
    parents: ReadonlyArray<ObjectId>,
    message: string,
  ): Promise<ObjectId> =>
    createCommit(ctx, {
      tree,
      parents,
      author,
      committer,
      message,
      extraHeaders: [],
    });
  return {
    index: (tree) => mkCommit(tree, [base.b], indexMessage(branch, abbrev, subject)),
    untracked: (tree) => mkCommit(tree, [], untrackedMessage(branch, abbrev, subject)),
    stash: (tree, parents) => mkCommit(tree, parents, stashMessage),
    stashMessage,
  };
};

const directoryOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/**
 * git builds a tree by checking the blobs of every directory it rebuilds: a missing one beside
 * a changed path stops the snapshot before any stash is written.
 */
const rebuiltDirectories = (changed: ReadonlyArray<FilePath>): ReadonlySet<string> => {
  const rebuilt = new Set<string>();
  for (const path of changed) {
    rebuilt.add('');
    for (let dir = directoryOf(path); dir !== ''; dir = directoryOf(dir)) rebuilt.add(dir);
  }
  return rebuilt;
};

const refuseMissingBlobs = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
  changed: ReadonlyArray<FilePath>,
): Promise<void> => {
  const rebuilt = rebuiltDirectories(changed);
  const isPartialClone = lazily(async () => (await readPromisorRemoteNames(ctx)).length > 0);
  for (const { path, id, mode, flags } of entries) {
    if (isGitlink(mode) || flags.intentToAdd || !rebuilt.has(directoryOf(path))) continue;
    // git does not look for a sparse-excluded blob of a partial clone while it writes a tree.
    if (flags.skipWorktree && (await isPartialClone())) continue;
    if (!(await hasObject(ctx, id, { mode: 'recheck' }))) await readBlob(ctx, id);
  }
};

const unstagedPaths = (tracked: ReadonlyArray<TrackedEntry>): ReadonlyArray<FilePath> =>
  tracked
    .filter(({ state }) => state !== 'unchanged' && state !== 'occluded')
    .map(({ entry }) => entry.path);

/**
 * Write the index, untracked and WIP commits in git's order, so a refusal while hashing
 * leaves the same unreachable commits git leaves.
 */
const createStashCommits = async (
  ctx: Context,
  workDir: string,
  inputs: CommitInputs,
): Promise<StashWrite> => {
  const { base, found, opts, identities } = inputs;
  const writer = await stashCommitWriter(ctx, base, opts, identities);
  await refuseMissingBlobs(ctx, found.indexEntries, found.stagedPaths);
  const i = await writer.index(found.iTree);
  const untracked = await hashUntracked(ctx, workDir, found.untrackedFiles, found.scope);
  const u =
    opts.includeUntracked === true
      ? [await writer.untracked(await synthesizeTreeFromIndex(ctx, untracked.entries))]
      : [];
  await refuseIntentToAddInWorkTree(
    ctx,
    workDir,
    found.tracked.map(({ entry }) => entry),
  );
  const working = await projectWorkingTree(ctx, workDir, found.tracked, found.scope);
  await refuseMissingBlobs(ctx, working.entries, unstagedPaths(found.tracked));
  const wTree = await synthesizeTreeFromIndex(ctx, working.entries);
  const stash = await writer.stash(wTree, [base.b, i, ...u]);
  return { stash, message: writer.stashMessage, working, untracked };
};

export type { StashDropResult } from '../primitives/stash-ref.js';

export type StashListEntry = StashStackEntry;
export interface StashListResult {
  readonly entries: ReadonlyArray<StashListEntry>;
}

/** List the stash stack, newest-first (`stash@{0}` first). */
export const stashList = async (ctx: Context): Promise<StashListResult> => {
  await gateStash(ctx, 'stash list');
  const entries = await readStashStack(ctx);
  if (entries.length > 0) await assertDiffConfigValid(ctx, 'ui');
  return { entries };
};

export interface StashDropInput {
  readonly index?: number;
}

/** Drop `stash@{index}` (default newest) from the stack. */
export const stashDrop = async (
  ctx: Context,
  input: StashDropInput = {},
): Promise<StashDropResult> => {
  await gateStash(ctx, 'stash drop');
  return dropStashEntry(ctx, input.index ?? 0);
};

interface ResetInputs {
  readonly workDir: string;
  readonly base: BaseState;
  readonly iTree: ObjectId;
  readonly untracked: UntrackedProjection;
  readonly emptyDirectories: ReadonlyArray<FilePath>;
  readonly opts: StashPushInput;
}

/** Paths whose entry differs between two trees (present in one only, or another id or mode). */
const pathsDifferingBetween = async (
  ctx: Context,
  left: ObjectId,
  right: ObjectId,
): Promise<ReadonlyArray<IndexPath>> => {
  const [leftFlat, rightFlat] = await Promise.all([
    flattenEscapedTree(ctx, left),
    flattenEscapedTree(ctx, right),
  ]);
  const differing: IndexPath[] = [];
  for (const [path, entry] of leftFlat.entries) {
    const other = rightFlat.entries.get(path);
    if (other?.id !== entry.id || other.mode !== entry.mode)
      differing.push(indexPathOfEscaped(path));
  }
  for (const path of rightFlat.entries.keys()) {
    if (!leftFlat.entries.has(path)) differing.push(indexPathOfEscaped(path));
  }
  return differing;
};

/** Git resets to HEAD, then restores the index paths in place: their cache-tree chains go stale. */
const keptIndexPaths = async (
  ctx: Context,
  { base, iTree, opts }: ResetInputs,
): Promise<ReadonlyArray<IndexPath>> =>
  opts.keepIndex === true ? pathsDifferingBetween(ctx, iTree, base.bTree) : [];

/**
 * git runs `clean -d` over the stashed untracked files before its reset: a directory they
 * alone filled disappears, and so does every untracked directory holding no file; one still
 * holding anything (tracked or ignored files) stays.
 */
const cleanStashedUntracked = async (
  ctx: Context,
  workDir: string,
  { untracked, emptyDirectories }: Pick<ResetInputs, 'untracked' | 'emptyDirectories'>,
  currentIndex: GitIndex,
): Promise<void> => {
  for (const path of untracked.paths) await removeWorkingTreeFile(ctx, path);
  await pruneDirectoriesFrom(
    ctx,
    workDir,
    [...untracked.paths.map(parentDirectory), ...emptyDirectories],
    survivingDirectoriesOf(currentIndex.entries.map(escapedPathOf)),
  );
};

/** Reset the working tree + index to HEAD (or the index tree under `--keep-index`). */
const resetAfterPush = async (
  ctx: Context,
  lock: IndexLock,
  inputs: ResetInputs,
): Promise<void> => {
  const { workDir, base, iTree, opts } = inputs;
  const currentIndex = await readIndex(ctx);
  // Stryker disable next-line ConditionalExpression: equivalent — when `includeUntracked` is falsy `untracked.paths` is always empty and, with no untracked files to read (`NO_UNTRACKED`), `emptyDirectories` is empty too, so the `if(true)` variant iterates empty lists (no-op); the `if(false)` variant is killed by the `-u` removal test.
  if (opts.includeUntracked === true)
    await cleanStashedUntracked(ctx, workDir, inputs, currentIndex);
  const target = opts.keepIndex === true ? iTree : base.bTree;
  const sparse = await loadSparseMatcher(ctx);
  const result = await narrowedToFirstPath(
    () =>
      materializeTreeJudging(
        ctx,
        {
          targetTree: target,
          currentIndex,
          force: true,
          forceRewriteAll: true,
          ...(sparse !== undefined ? { sparse } : {}),
        },
        'oneway',
      ),
    workingTreeDirty,
  );
  await lock.commit(result.newIndexEntries, 'replace', {
    verified: result.verified,
    restagedPaths: await keptIndexPaths(ctx, inputs),
  });
};

export interface StashApplyInput {
  readonly index?: number;
  readonly restoreIndex?: boolean;
}

export interface StashConflict {
  readonly path: FilePath;
  readonly type: ConflictType;
}

export interface StashApplyConflict {
  readonly kind: 'conflict';
  readonly conflicts: ReadonlyArray<StashConflict>;
  /** What git printed after the conflict: untracked files the restore left alone. */
  readonly untrackedNotRestored?: UntrackedNotRestored;
}

/** A file a stash apply moved out of the way of a skip-worktree path it checked out, as git's warning names it. */
export interface StashMovedAside {
  readonly path: FilePath;
  /** The path, then `.stash.` and 6 random characters, relative to the work tree. */
  readonly to: FilePath;
}

export type StashApplyResult =
  | {
      readonly kind: 'applied';
      readonly stash: ObjectId;
      /** Files git's warning reports as renamed to make room; absent when none. */
      readonly movedAside?: ReadonlyArray<StashMovedAside>;
    }
  | StashApplyConflict;

interface StashParents {
  readonly base: ObjectId;
  readonly indexParent: ObjectId;
  readonly untrackedParent: ObjectId | undefined;
  readonly wTree: ObjectId;
}

/** Parse a W commit's parents into the stash trio's commit oids. */
const parseStashCommit = async (ctx: Context, w: ObjectId): Promise<StashParents> => {
  const obj = await readObject(ctx, w);
  if (obj.type !== 'commit') throw unexpectedObjectType('commit', obj.type, w);
  const [base, indexParent, untrackedParent] = obj.data.parents;
  // A well-formed stash W always has at least [base, index] parents; fewer means
  // the ref points at a non-stash commit.
  if (base === undefined || indexParent === undefined) {
    throw invalidCommit(REASON_NOT_A_STASH_COMMIT);
  }
  return { base, indexParent, untrackedParent, wTree: obj.data.tree };
};

/** git restores untracked files through a checkout of a temporary index holding exactly them. */
const untrackedWriter = (
  ctx: Context,
  entries: ReadonlyMap<FilePath, { readonly id: ObjectId }>,
): WorkingTreeWriter =>
  createWorkingTreeWriter(ctx, {
    provider: lazily(() =>
      buildAttributeProvider(ctx, {
        kind: 'index-first',
        index: attributeBlobLookup([...entries].map(([path, { id }]) => ({ path, id }))),
      }),
    ),
    settings: lazily(() => readEolSettings(ctx)),
    limiter: limiterFor(ctx, 'cpuBound'),
  });

type RestoreVerdict =
  | { readonly kind: 'free' }
  | { readonly kind: 'exists' }
  | { readonly kind: 'blocked'; readonly at: FilePath };

const FREE: RestoreVerdict = { kind: 'free' };
const EXISTS: RestoreVerdict = { kind: 'exists' };

/** git's checkout-index judges each entry: a leading file or link stops the restore, a present path is skipped. */
const restoreVerdict = async (
  ctx: Context,
  workDir: string,
  scanner: LeadingPathScanner,
  path: FilePath,
): Promise<RestoreVerdict> => {
  if (hasEscapedBytes(path)) return FREE;
  const obstruction = await scanner.obstructingLeadingComponent(path);
  if (obstruction !== undefined) return { kind: 'blocked', at: obstruction.path };
  return (await pathIsOccupied(ctx, joinPath(workDir, path))) ? EXISTS : FREE;
};

/**
 * Whole-tree name gate before the first write: a stash's untracked tree is
 * attacker-controllable, so a hostile entry name (`.git/**`, a `.git` alias,
 * a traversal) must refuse the entire restore untouched — mirroring the
 * index-write boundary a checkout crosses.
 */
const validateUntrackedNames = (ctx: Context, flat: EscapedFlatTree): void => {
  const pathRules = indexPathRulesOf(ctx);
  for (const [path, entry] of flat.entries) {
    pathRules.validateTreePath(path, entry.mode);
  }
};

/** Write each untracked entry git's checkout-index would, in index order, and report the rest. */
const restoreEntries = async (
  ctx: Context,
  workDir: string,
  flat: EscapedFlatTree,
): Promise<UntrackedNotRestored> => {
  // One scanner for the whole restore: its per-directory memo means a deep
  // untracked tree with many paths under the same symlinked directory costs
  // one `lstat` per distinct directory, not one per path.
  const scanner = createLeadingPathScanner(ctx);
  const writer = untrackedWriter(ctx, flat.entries);
  const existing: FilePath[] = [];
  for (const [path, entry] of flat.entries) {
    const verdict = await restoreVerdict(ctx, workDir, scanner, path);
    switch (verdict.kind) {
      case 'blocked':
        return { existing, blockedAt: verdict.at };
      case 'exists':
        existing.push(path);
        break;
      case 'free':
        await writer.writeBlob(path, entry.id, entry.mode, scanner);
        forgetAfterLink(scanner, [entry.mode]);
        break;
    }
  }
  return { existing };
};

/** Check out the untracked tree into the working tree and report what was not restored. */
const restoreUntracked = async (
  ctx: Context,
  workDir: string,
  uTree: ObjectId,
): Promise<UntrackedNotRestored> => {
  const flat = await flattenEscapedTree(ctx, uTree);
  validateUntrackedNames(ctx, flat);
  return restoreEntries(ctx, workDir, flat);
};

/** git skips `--index` when the stash staged nothing, or the index already equals what was staged. */
const hasStagedChanges = (trees: {
  readonly bTree: ObjectId;
  readonly cTree: ObjectId;
  readonly iTree: ObjectId;
}): boolean => trees.iTree !== trees.bTree && trees.iTree !== trees.cTree;

/** git's `has_index` branch: the stashed index on top of the current one, judged before any write. */
const judgeIndexSide = async (
  ctx: Context,
  app: StashApplication,
  cTree: ObjectId,
): Promise<ObjectId | undefined> => {
  if (app.input.restoreIndex !== true) return undefined;
  const iTree = await commitTreeOf(ctx, app.parsed.indexParent);
  if (!hasStagedChanges({ bTree: app.bTree, cTree, iTree })) return undefined;
  const verdict = await judgeStagedPatch(ctx, { bTree: app.bTree, cTree, iTree });
  if (verdict.kind === 'refused') throw stashIndexConflict(verdict.paths);
  return verdict.tree;
};

const indexOrdered = (paths: ReadonlyArray<IndexPath>): ReadonlyArray<FilePath> =>
  sortByPath(paths, escapedPathOf).map((entry) => entry.path);

const resetIndexTo = async (
  ctx: Context,
  lock: IndexLock,
  tree: ObjectId,
  currentIndex: GitIndex,
): Promise<void> => {
  const entries = await buildIndexFromTree(ctx, { targetTree: tree, currentIndex });
  const refreshed = await refreshedIndex(ctx, { ...currentIndex, entries });
  await lock.commit(refreshed.currentIndex.entries, 'replace', { verified: refreshed.verified });
};

type UnstageInputs = {
  readonly cTree: ObjectId;
  readonly currentIndex: GitIndex;
  readonly stagedTree: ObjectId | undefined;
};

/** git's `reset_head()` reads an unborn HEAD as the empty tree. */
const headTreeOrEmpty = async (ctx: Context): Promise<ObjectId> => {
  const head = await readHeadRaw(ctx);
  try {
    return await commitTreeOf(ctx, await resolveHeadCommit(ctx, head));
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'NO_INITIAL_COMMIT') {
      return emptyTreeOid(ctx.hashConfig);
    }
    throw err;
  }
};

/** git's `reset_head()` then `unclean()`: a staged state to reinstate meets an index off HEAD. */
const unstageOffHead = async (
  ctx: Context,
  lock: IndexLock,
  inputs: UnstageInputs,
): Promise<SettledApply | undefined> => {
  if (inputs.stagedTree === undefined) return undefined;
  const headTree = await headTreeOrEmpty(ctx);
  if (headTree === inputs.cTree) return undefined;
  const differing = await pathsDifferingBetween(ctx, headTree, inputs.cTree);
  await resetIndexTo(ctx, lock, headTree, inputs.currentIndex);
  return { kind: 'would-overwrite', localChanges: indexOrdered(differing), untracked: [] };
};

/**
 * git's one-way reset leaves an entry whose id and mode agree with the target exactly as the merge
 * wrote it, flags included; a changed entry keeps the merged entry's skip-worktree bit, as git's
 * `merged_entry` migrates it.
 */
const keepingUnchanged = (
  projected: ReadonlyArray<IndexEntry>,
  written: GitIndex,
): ReadonlyArray<IndexEntry> => {
  const donors = new Map(written.entries.map((e) => [indexPathKey(e), e]));
  return projected.map((entry) => {
    const donor = donors.get(indexPathKey(entry));
    if (donor === undefined) return entry;
    if (donor.id === entry.id && donor.mode === entry.mode) return donor;
    return { ...entry, flags: { ...entry.flags, skipWorktree: donor.flags.skipWorktree } };
  });
};

/**
 * Reinstate the staged state (`--index`). The donor is the index the work-tree merge just wrote:
 * git's one-way reset keeps that entry, with its stat and flags, when its id and mode agree with
 * the target; a changed entry meets the sparse patterns.
 */
const reinstateIndex = async (
  ctx: Context,
  lock: IndexLock,
  args: { readonly stagedTree: ObjectId; readonly writtenIndex: GitIndex },
): Promise<void> => {
  const sparse = await loadSparseMatcher(ctx);
  const projected = await buildIndexFromTree(ctx, {
    targetTree: args.stagedTree,
    currentIndex: args.writtenIndex,
    ...(sparse !== undefined ? { sparse } : {}),
  });
  await lock.commit(keepingUnchanged(projected, args.writtenIndex), 'replace');
};

/** Apply `stash@{index}` (default newest) onto the working tree via a 3-way merge. */
export const stashApply = async (
  ctx: Context,
  input: StashApplyInput = {},
): Promise<StashApplyResult> => {
  const workDir = await gateStash(ctx, 'stash apply');
  const stash = await resolveStashEntry(ctx, input.index ?? 0);
  await refreshAndWriteIndex(ctx);
  return applyStashCommit(ctx, workDir, stash, input);
};

/** Refuses a stash whose raw names the apply would leave out: nothing would name them once it is gone. */
const assertRestorable = async (
  ctx: Context,
  workDir: string,
  w: ObjectId,
  { restoreIndex }: StashApplyInput,
): Promise<void> => {
  const { base, indexParent, untrackedParent, wTree } = await parseStashCommit(ctx, w);
  await refuseDroppedRaw(ctx, workDir, {
    base: await commitTreeOf(ctx, base),
    parts: restoreIndex === true ? [wTree] : [wTree, await commitTreeOf(ctx, indexParent)],
    untracked: untrackedParent && (await commitTreeOf(ctx, untrackedParent)),
  });
};

const applyWhole = async (
  ctx: Context,
  workDir: string,
  w: ObjectId,
): Promise<StashApplyResult> => {
  await assertRestorable(ctx, workDir, w, {});
  return applyStashCommit(ctx, workDir, w, {});
};

/**
 * git's `apply_autostash`: re-apply the autostash; on a conflict keep the
 * conflicted tree and store the stash in `refs/stash` (`autostash`).
 */
export const applyAutostash = async (ctx: Context, w: ObjectId): Promise<void> => {
  const workDir = requireWorkTree(ctx, 'rebase');
  const result = await applyWhole(ctx, workDir, w).catch((err: unknown) => {
    if (!(err instanceof TsgitError)) throw err;
    return err;
  });
  if (!(result instanceof TsgitError) && result.kind === 'applied') {
    ctx.logger?.info?.('Applied autostash.');
    return;
  }
  await pushStashRef(ctx, w, AUTOSTASH);
  const refusal = result instanceof TsgitError ? { code: result.data.code } : undefined;
  ctx.logger?.warn?.(AUTOSTASH_CONFLICT, refusal);
};

/** Runs what comes before a state file names the autostash: until then a refusal leaves nobody to give it back. */
export const returningAutostash = async <T>(
  ctx: Context,
  stash: ObjectId | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (stash !== undefined) await applyAutostash(ctx, stash);
    throw error;
  }
};

/** git's `apply_autostash_ref(MERGE_AUTOSTASH)`: re-apply a merge's autostash, if any. */
export const applyMergeAutostash = async (ctx: Context): Promise<void> => {
  const stash = await takeMergeAutostash(ctx);
  if (stash !== undefined) await applyAutostash(ctx, stash);
};

const AUTOSTASH_CONFLICT =
  'Your local changes are stashed, however applying them\n' +
  'resulted in conflicts.  You can either resolve the conflicts\n' +
  'and then discard the stash with "git stash drop", or, if you\n' +
  'do not want to resolve them now, run "git reset --hard" and\n' +
  'apply the local changes later by running "git stash pop".';

const applyStashCommit = async (
  ctx: Context,
  workDir: string,
  w: ObjectId,
  input: StashApplyInput,
): Promise<StashApplyResult> => {
  const parsed = await parseStashCommit(ctx, w);
  const bTree = await commitTreeOf(ctx, parsed.base);
  const uTree =
    parsed.untrackedParent !== undefined
      ? await commitTreeOf(ctx, parsed.untrackedParent)
      : undefined;
  const lock = await acquireIndexLock(ctx);
  try {
    return await applyUnderLock(ctx, lock, { workDir, w, input, parsed, bTree, uTree });
  } finally {
    await lock.release();
  }
};

/** A stash being applied: its commit, its parents' trees and how to apply it. */
interface StashApplication {
  readonly workDir: string;
  readonly w: ObjectId;
  readonly input: StashApplyInput;
  readonly parsed: StashParents;
  readonly bTree: ObjectId;
  readonly uTree: ObjectId | undefined;
}

const NOTHING_RESTORED: UntrackedNotRestored = { existing: [] };

const isReported = (restore: UntrackedNotRestored): boolean =>
  restore.existing.length > 0 || restore.blockedAt !== undefined;

const reportOf = (restore: UntrackedNotRestored) =>
  isReported(restore) ? { untrackedNotRestored: restore } : {};

const movedAsideOf = (moved: ReadonlyArray<StashMovedAside>) =>
  moved.length > 0 ? { movedAside: moved } : {};

/** git's `apply --cached` rebuilds each entry the staged change touches: the skip-worktree bit does not survive it. */
const withoutSkipOnStaged = async (
  ctx: Context,
  app: StashApplication,
  index: GitIndex,
): Promise<GitIndex> => {
  const iTree = await commitTreeOf(ctx, app.parsed.indexParent);
  const touched = new Set((await pathsDifferingBetween(ctx, app.bTree, iTree)).map(escapedPathOf));
  const cleared = index.entries.map((entry) =>
    entry.flags.skipWorktree && touched.has(escapedPathOf(entry))
      ? { ...entry, flags: { ...entry.flags, skipWorktree: false } }
      : entry,
  );
  return cleared.some((entry, i) => entry !== index.entries[i])
    ? { ...index, entries: cleared }
    : index;
};

/** Merge the stash, settle the index, restore its untracked files, then report the outcome. */
const applyUnderLock = async (
  ctx: Context,
  lock: IndexLock,
  app: StashApplication,
): Promise<StashApplyResult> => {
  const currentIndex = await readIndex(ctx);
  rejectUnmergedIndex(currentIndex.entries);
  const cTree = await synthesizeTreeFromIndex(ctx, currentIndex.entries);
  const { bTree, parsed, uTree } = app;
  const stagedTree = await judgeIndexSide(ctx, app, cTree);
  const mergeIndex =
    stagedTree === undefined ? currentIndex : await withoutSkipOnStaged(ctx, app, currentIndex);
  const settled =
    (await unstageOffHead(ctx, lock, { cTree, currentIndex, stagedTree })) ??
    (await mergeAndSettle(ctx, lock, {
      bTree,
      cTree,
      wTree: parsed.wTree,
      currentIndex: mergeIndex,
      unflagged: mergeIndex !== currentIndex,
      stagedTree,
    }));
  const restore =
    uTree === undefined ? NOTHING_RESTORED : await restoreUntracked(ctx, app.workDir, uTree);
  return reportApply(settled, restore, app.w);
};

type SettledApply =
  | { readonly kind: 'clean'; readonly movedAside: ReadonlyArray<StashMovedAside> }
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<StashConflict> }
  | (WouldOverwriteClasses & { readonly kind: 'would-overwrite' });

type SettleInputs = {
  readonly currentIndex: GitIndex;
  /** The merge saw an index whose flags differ from the one on disk: a refusal writes it, as git's reset did. */
  readonly unflagged: boolean;
  readonly stagedTree: ObjectId | undefined;
};

const mergeAndSettle = async (
  ctx: Context,
  lock: IndexLock,
  inputs: SettleInputs & {
    readonly bTree: ObjectId;
    readonly cTree: ObjectId;
    readonly wTree: ObjectId;
  },
): Promise<SettledApply> => {
  const { bTree, cTree, wTree, ...settle } = inputs;
  const merged = await mergeStash(ctx, { bTree, cTree, wTree, currentIndex: settle.currentIndex });
  return settleIndex(ctx, lock, merged, settle);
};

/** Write the index the merge calls for; a refused merge writes nothing. */
const settleIndex = async (
  ctx: Context,
  lock: IndexLock,
  merged: StashMerge,
  app: SettleInputs,
): Promise<SettledApply> => {
  switch (merged.kind) {
    case 'would-overwrite':
      if (app.unflagged) await lock.commit(app.currentIndex.entries, 'replace');
      return merged;
    case 'conflict':
      await lock.commit(merged.indexEntries, 'replace');
      return { kind: 'conflict', conflicts: toConflictList(merged.conflicts) };
    case 'clean':
      return {
        kind: 'clean',
        movedAside: await settleCleanIndex(ctx, lock, merged.newIndexEntries, app),
      };
  }
};

const settleCleanIndex = async (
  ctx: Context,
  lock: IndexLock,
  newIndexEntries: ReadonlyArray<IndexEntry>,
  { currentIndex, stagedTree }: SettleInputs,
): Promise<ReadonlyArray<StashMovedAside>> => {
  if (stagedTree !== undefined) {
    const writtenIndex = { ...currentIndex, entries: newIndexEntries };
    await reinstateIndex(ctx, lock, { stagedTree, writtenIndex });
    return [];
  }
  const { entries: checkedOut, movedAside } = await checkOutSkippedChanges(
    ctx,
    newIndexEntries,
    currentIndex.entries,
  );
  const { entries, restagedPaths } = unstageChangesUnlessNew(checkedOut, currentIndex.entries);
  await lock.commit(entries, 'replace', { restagedPaths });
  return movedAside;
};

/** Leaving a stashed path unwritten is a failure: git exits 128 there, 1 being reserved for a conflict. A conflict that also left an untracked path unwritten is returned with `untrackedNotRestored`, which is git's 128 case. */
const reportApply = (
  settled: SettledApply,
  restore: UntrackedNotRestored,
  stash: ObjectId,
): StashApplyResult => {
  switch (settled.kind) {
    case 'would-overwrite':
      throw stashApplyWouldOverwrite(settled, isReported(restore) ? restore : undefined);
    case 'conflict':
      return { kind: 'conflict', conflicts: settled.conflicts, ...reportOf(restore) };
    case 'clean':
      if (isReported(restore)) throw stashUntrackedNotRestored(restore);
      return { kind: 'applied', stash, ...movedAsideOf(settled.movedAside) };
  }
};

type StashMerge =
  | { readonly kind: 'clean'; readonly newIndexEntries: ReadonlyArray<IndexEntry> }
  | Extract<ApplyMergeResult, { readonly kind: 'conflict' | 'would-overwrite' }>;

const unchangedMerge = (currentIndex: GitIndex): StashMerge => ({
  kind: 'clean',
  newIndexEntries: currentIndex.entries,
});

/** Three-way merge the stash's work tree onto the current index; refuse a clobber. */
const mergeStash = async (
  ctx: Context,
  trees: {
    readonly bTree: ObjectId;
    readonly cTree: ObjectId;
    readonly wTree: ObjectId;
    readonly currentIndex: GitIndex;
  },
): Promise<StashMerge> => {
  // git's merge returns early when the stash tree is its base: no merge, no AUTO_MERGE.
  if (trees.wTree === trees.bTree) return unchangedMerge(trees.currentIndex);
  const result = await applyMergeToWorktree(ctx, {
    baseTree: trees.bTree,
    oursTree: trees.cTree,
    theirsTree: trees.wTree,
    currentIndex: trees.currentIndex,
    labels: STASH_LABELS,
    refreshedIndex: true,
  });
  if (result.kind !== 'clean') return result;
  return { kind: 'clean', newIndexEntries: result.result.newIndexEntries };
};

export type StashPopResult =
  | {
      readonly kind: 'applied';
      readonly stash: ObjectId;
      readonly dropped: ObjectId;
      /** Files git's warning reports as renamed to make room; absent when none. */
      readonly movedAside?: ReadonlyArray<StashMovedAside>;
    }
  | StashApplyConflict;

/** Apply `stash@{index}` then drop it; on conflict the stash is retained. */
export const stashPop = async (
  ctx: Context,
  input: StashApplyInput = {},
): Promise<StashPopResult> => {
  // Gated here, ahead of the `stashApply` delegation below, so a work-tree
  // refusal names 'stash pop' rather than the delegate's own 'stash apply'.
  const workDir = await gateStash(ctx, 'stash pop');
  await assertRestorable(ctx, workDir, await resolveStashEntry(ctx, input.index ?? 0), input);
  const applied = await stashApply(ctx, input);
  if (applied.kind === 'conflict') return applied;
  const dropped = await stashDrop(ctx, { index: input.index ?? 0 });
  return {
    kind: 'applied',
    stash: applied.stash,
    dropped: dropped.dropped,
    ...movedAsideOf(applied.movedAside ?? []),
  };
};
