import { envBadBooleanValue } from '../../domain/commands/error.js';
import { parseGitBoolean } from '../../domain/config/config-ini.js';
import { primaryPath } from '../../domain/diff/change-path.js';
import {
  type ConflictKind,
  classifyUnmerged,
  comparePaths,
  type DiffChange,
  type FlatTree,
  type GroupedIndex,
  type TreeDiff,
  type UnmergedEntryGroup,
} from '../../domain/diff/index.js';
import {
  diffIndexAgainstTreeKeyed,
  groupUnmergedEntriesKeyed,
} from '../../domain/diff/index-diff.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPathKey,
  indexPathKey,
  keyOfPath,
  viewOfEscaped,
} from '../../domain/git-index/index-path-key.js';
import { unmergedModeDonor } from '../../domain/git-index/unmerged-mode-donor.js';
import { hasEscapedBytes, lossyView } from '../../domain/objects/encoding.js';
import { type ExecutableBitTrust, indexModeFromStat } from '../../domain/objects/file-mode.js';
import { FILE_MODE, type FileMode, type RefName } from '../../domain/objects/index.js';
import type { FilePath, ObjectId } from '../../domain/objects/object-id.js';
import type { Context } from '../../ports/context.js';
import type {
  WorkingTreeComparison,
  WorkingTreeDelta,
} from '../primitives/compare-working-tree-entry.js';
import { assertValidPromisorRemoteConfig } from '../primitives/internal/boolean-config-guard.js';
import { boundedMapFor } from '../primitives/internal/concurrency.js';
import {
  assertOperationalRepositoryWithDiffConfig,
  type DiffConfigClass,
} from '../primitives/internal/diff-config-gate.js';
import { withFilterProcessPool } from '../primitives/internal/filter-process-pool.js';
import { acquireOptionalIndexLock, type IndexLock } from '../primitives/internal/index-lock.js';
import { joinPath } from '../primitives/internal/join-working-tree-path.js';
import { assertOperationalRepositorySettingsFirst } from '../primitives/internal/repo-state.js';
import {
  scanTrackedEntries,
  type TrackedScan,
  verifiedBy,
} from '../primitives/internal/scan-tracked-entries.js';
import { readExecutableBitTrust } from '../primitives/read-executable-bit-trust.js';
import { readHeadTreeEscaped } from '../primitives/read-head-tree.js';
import { readIndex } from '../primitives/read-index.js';
import { isUnreadableRef, resolveRefOrMissing } from '../primitives/resolve-ref.js';
import type { WalkWorkingTreeEntry } from '../primitives/types.js';
import { walkWorkingTree, walkWorkingTreeForRemoval } from '../primitives/walk-working-tree.js';
import { buildRepoIgnorePredicate } from './internal/build-ignore-evaluator.js';
import { embeddedRepositories } from './internal/embedded-repository.js';
import { createGranularityTracker } from './internal/progress-tracker.js';
import { decodedPathOf, pruneGitlinkDirectories } from './internal/prune-gitlink-directories.js';
import { updateIndexIfAble } from './internal/refresh-index.js';
import { branchRefFromHead, readHeadRaw, requireWorkTree } from './internal/repo-state.js';
import { resolveRevisionName } from './internal/revision-name.js';
import { readStatusRenameConfig } from './internal/status-rename-config.js';
import {
  NO_PAIRING,
  pairStagedRenames,
  pairWorktreeRenames,
  type StagedPairing,
  similarityPercent,
  type WorktreePair,
} from './internal/status-rename-pairing.js';
import {
  type SubmoduleIgnore,
  type SubmoduleState,
  submoduleIgnores,
  submoduleState,
} from './internal/submodule-state.js';

export type ChangeKind =
  'modified' | 'added' | 'deleted' | 'type-changed' | 'mode-changed' | 'renamed' | 'copied';

export type { ConflictKind } from '../../domain/diff/index.js';

/** A blob reference on one side of a comparison: its object id and file mode. */
export interface BlobSide {
  readonly id: ObjectId;
  readonly mode: FileMode;
}

/**
 * The working-tree side of a change: mode only. The working file need not be in
 * the object store, so git reports its mode (`mW`) but no working blob oid.
 */
export interface WorktreeSide {
  readonly mode: FileMode;
}

/**
 * One tracked path with a staged and/or unstaged change — the structured form of
 * `git status --porcelain=v2`'s ordinary changed-entry line. At least one of
 * `staged` (index vs HEAD, git's X) and `unstaged` (worktree vs index, git's Y) is
 * present. The `head` / `index` / `worktree` sides carry the blobs that form the
 * change's diffs; a side is omitted when the path does not exist there (staged add
 * → no `head`; staged delete → no `index`; deleted in the worktree → no
 * `worktree`). The `head` side of a renamed or copied record is the source's HEAD
 * blob, read at `origin.path`. The hunks for any path are one read away — staged: `head` blob ↔
 * `index` blob; unstaged: `index` blob ↔ the working file at `path`.
 */
export interface ChangedPath {
  readonly path: FilePath;
  readonly staged?: ChangeKind;
  readonly unstaged?: ChangeKind;
  readonly head?: BlobSide;
  readonly index?: BlobSide;
  readonly worktree?: WorktreeSide;
  /** The source of a rename or copy, in either column: git's `<origPath>`, and its `<X|Y><score>` as an integer percentage. */
  readonly origin?: { readonly path: FilePath; readonly score: number };
  /**
   * git's porcelain v2 `S<c><m><u>` submodule field, present on a row whose HEAD or index
   * side is a gitlink and absent otherwise: `commitChanged` (`C`) is the submodule's HEAD
   * differing from the recorded commit, `trackedChanges` (`M`) its own tracked changes,
   * `untrackedChanges` (`U`) its untracked files.
   */
  readonly submodule?: {
    readonly commitChanged: boolean;
    readonly trackedChanges: boolean;
    readonly untrackedChanges: boolean;
  };
}

/**
 * An unmerged (conflicted) path: its git conflict state plus the per-stage blobs
 * (`base` = stage 1, `ours` = stage 2, `theirs` = stage 3; omitted when that stage
 * is absent) and the conflicted file's on-disk mode (`worktree`, git's `mW`;
 * omitted when the file is absent on disk). The stages plus `worktree` make the
 * entry lossless against git's porcelain unmerged reporting (v1 `XY` from `kind`,
 * the full v2 `u`-line modes/oids from the stages and `worktree`).
 */
export interface UnmergedEntry {
  readonly kind: ConflictKind;
  readonly path: FilePath;
  readonly base?: BlobSide;
  readonly ours?: BlobSide;
  readonly theirs?: BlobSide;
  readonly worktree?: WorktreeSide;
}

/** Options for {@link status}. */
export interface StatusOptions {
  /**
   * Write refreshed stat data back to the index under the optional `index.lock`.
   * Default `true`; `false` is git's `--no-optional-locks status`: no lock is taken
   * and the index is never written. `GIT_OPTIONAL_LOCKS` in the context env disables
   * it too; `refresh: false` takes precedence and skips reading the variable.
   */
  readonly refresh?: boolean;
}

export interface StatusResult {
  readonly branch: RefName | undefined;
  readonly detached: boolean;
  readonly changes: ReadonlyArray<ChangedPath>;
  readonly untracked: ReadonlyArray<FilePath>;
  readonly unmerged: ReadonlyArray<UnmergedEntry>;
  readonly clean: boolean;
}

const STATUS_SCAN_OP = 'status:scan';
const STATUS_SCAN_GRANULARITY = 100;

/**
 * Summarize the state of the working tree against git's columns, one correlated
 * record per changed path. `changes` carries each tracked path's **staged** column
 * (index vs HEAD-tree, git's "Changes to be committed") and **working-tree** column
 * (index vs working tree) together with the blob endpoints of each side — the
 * structured form of `git status --porcelain=v2`'s ordinary line. `untracked` is
 * the separate set of untracked paths (git's `?` lines; a directory holding another
 * repository is listed once, with a trailing slash); `unmerged` is the
 * conflicted column (stage 1/2/3 blobs, git's "Unmerged paths"). A conflicted path
 * is reported only under `unmerged`. `clean` is true only when all three are empty.
 *
 * Progress reporting: emits `status:scan` start before the working-tree fan-out,
 * updates every 100 lstat completions, and end in a finally block so the consumer
 * always pairs start with end. `total` is undefined — a design choice that avoids
 * revealing repository size to non-trusted progress sinks.
 */
export const status = (ctx: Context, opts: StatusOptions = {}): Promise<StatusResult> =>
  withFilterProcessPool(ctx, () => statusInScope(ctx, opts));

/**
 * git's `-uno` (`no`), its default untracked walk (`all`), or that walk before a removal
 * (`before-removal`): a name that is not UTF-8 is then untracked, whatever its decoded view matches.
 */
export type UntrackedFilesMode = 'all' | 'no' | 'before-removal';

/**
 * How a dirty check runs a checkout's status — git's `-uno` and `--ignore-submodules=none`
 * flags — never part of the public surface.
 */
export interface DirtyCheckStatusOptions extends StatusOptions {
  /** git's `-uno`: no untracked walk, in this status and in the ones it runs on its own submodules. */
  readonly untrackedFiles?: UntrackedFilesMode;
  /** git's `--ignore-submodules=<mode>` on the command line: every gitlink takes it, the configured modes unread. */
  readonly submoduleIgnore?: SubmoduleIgnore;
  /** The diff config class the gate validates; `describe --dirty`'s in-process check reads `none`. Default `status`. */
  readonly diffConfig?: StatusDiffConfig;
  /** The pairing used in place of the rename config, left unread; the dirty checks pass `NO_PAIRING`. */
  readonly pairing?: StagedPairing;
}

/**
 * The check that lets a command remove a checkout: only whether it is clean is read. As git runs it,
 * no configured mode hides a change of a submodule that would go with it.
 */
export const BEFORE_REMOVAL = {
  untrackedFiles: 'before-removal',
  submoduleIgnore: 'none',
  pairing: NO_PAIRING,
} as const satisfies DirtyCheckStatusOptions;

/** The diff config classes a status gate runs: its own, or none for an in-process dirty check. */
export type StatusDiffConfig = Extract<DiffConfigClass, 'status' | 'none'>;

/** The status git runs inside a submodule for a dirty check. */
export const statusForDirtyCheck = (
  ctx: Context,
  opts: DirtyCheckStatusOptions,
): Promise<StatusResult> => withFilterProcessPool(ctx, () => statusInScope(ctx, opts));

const OPTIONAL_LOCKS_ENV = 'GIT_OPTIONAL_LOCKS';

/** Whether status may take the optional index lock: `refresh: false` wins without
 *  reading the env (git's `--no-optional-locks` overwrites the variable); otherwise
 *  `GIT_OPTIONAL_LOCKS` decides, unset meaning enabled. */
const refreshEnabled = (ctx: Context, opts: StatusOptions): boolean => {
  if (opts.refresh === false) return false;
  const value = ctx.env?.get(OPTIONAL_LOCKS_ENV);
  if (value === undefined) return true;
  const parsed = parseGitBoolean(value);
  if (!parsed.ok) throw envBadBooleanValue(OPTIONAL_LOCKS_ENV, value);
  return parsed.value;
};

const HEAD_NAME = 'HEAD';

type StatusReport = Omit<StatusResult, 'branch' | 'detached'>;

/** What the report and the opportunistic refresh share, the lock held when refresh is enabled. */
interface LockedScan {
  readonly index: GitIndex;
  readonly tracked: TrackedEntries;
  readonly trackedScan: TrackedScan;
  readonly submodules: SubmoduleStates;
  readonly hidden: ReadonlySet<FilePath>;
  readonly workDir: string;
  readonly lock: IndexLock | undefined;
  readonly untrackedFiles: UntrackedFilesMode;
  readonly pairing: StagedPairing;
}

/** Scans untracked, reports, then refreshes the index when able; the lock is released whatever happens. */
const reportUnderLock = async (
  ctx: Context,
  {
    index,
    tracked,
    trackedScan,
    submodules,
    hidden,
    workDir,
    lock,
    untrackedFiles,
    pairing,
  }: LockedScan,
): Promise<StatusReport> => {
  try {
    const untracked =
      untrackedFiles === 'no'
        ? []
        : await scanUntracked(ctx, index, tracked.trackedPaths, untrackedFiles);
    const workingMap = withoutChanges(trackedScan.workingMap, hidden);
    const scanned = { workingMap, submodules, untracked };
    const report = await reportStatus(ctx, { index, tracked, scanned, workDir, pairing });
    await updateIndexIfAble(lock, index, trackedScan.refreshed, verifiedBy(trackedScan));
    return report;
  } finally {
    await lock?.release();
  }
};

type HeadView = Pick<StatusResult, 'branch' | 'detached'>;

const UNKNOWN_HEAD: HeadView = { branch: undefined, detached: false };

/** git's `branch.head`: the branch HEAD names, detached, or unknown when HEAD's chain cannot be read. */
const headViewOf = async (ctx: Context): Promise<HeadView> => {
  try {
    const head = await readHeadRaw(ctx);
    await resolveRefOrMissing(ctx, HEAD_NAME);
    return { branch: branchRefFromHead(head), detached: head.kind === 'direct' };
  } catch (err) {
    if (isUnreadableRef(err)) return UNKNOWN_HEAD;
    throw err;
  }
};

const gateStatusConfig = (ctx: Context, diffConfig: StatusDiffConfig): Promise<FilePath> =>
  diffConfig === 'none'
    ? assertOperationalRepositorySettingsFirst(ctx)
    : assertOperationalRepositoryWithDiffConfig(ctx, {
        diff: 'status',
        workTree: 'status',
        settingsFirst: true,
      });

const gateStatus = async (ctx: Context, opts: DirtyCheckStatusOptions): Promise<string> => {
  await gateStatusConfig(ctx, opts.diffConfig ?? 'status');
  return requireWorkTree(ctx, 'status');
};

const statusInScope = async (
  ctx: Context,
  opts: DirtyCheckStatusOptions,
): Promise<StatusResult> => {
  const workDir = await gateStatus(ctx, opts);
  // Promisor-remote guard (see assertValidPromisorRemoteConfig) — loaded up front.
  await assertValidPromisorRemoteConfig(ctx);
  const head = await headViewOf(ctx);
  // `readIndex` returns an empty index when the file is absent (fresh/unborn
  // repo); a thrown error means a corrupt index, which we let propagate rather
  // than fabricate an empty one — fabricating it would report every HEAD path as
  // a spurious staged deletion (git errors on a corrupt index too).
  const index = await readIndex(ctx);
  ctx.progress.start(STATUS_SCAN_OP);
  try {
    const report = await scanAndReport(ctx, opts, {
      index,
      tracked: trackedEntriesOf(index),
      workDir,
    });
    return { ...head, ...report };
  } finally {
    ctx.progress.end(STATUS_SCAN_OP);
  }
};

/** Scans the tracked tree, runs git's dirty check on its gitlinks (a refusal precedes any index write), then reports. */
const scanAndReport = async (
  ctx: Context,
  opts: DirtyCheckStatusOptions,
  { index, tracked, workDir }: Pick<LockedScan, 'index' | 'tracked' | 'workDir'>,
): Promise<StatusReport> => {
  const trackedScan = await scanTrackedTree(ctx, index, tracked);
  const refresh = refreshEnabled(ctx, opts);
  const untrackedFiles = opts.untrackedFiles ?? 'all';
  const gitmodules = { workDir, entries: index.entries };
  const paths = gitlinkPathsOf(tracked);
  const ignores = await submoduleIgnores(ctx, gitmodules, paths, opts.submoduleIgnore);
  const hidden = hiddenOf(ignores);
  const dirtyChecks = { refresh, ignores, untrackedFiles };
  const submodules = await submoduleStatesOf(ctx, tracked, trackedScan, dirtyChecks);
  const lock = refresh ? await acquireOptionalIndexLock(ctx) : undefined;
  const pairing = opts.pairing ?? (await readStatusRenameConfig(ctx));
  const scan = {
    index,
    tracked,
    trackedScan,
    submodules,
    hidden,
    workDir,
    lock,
    untrackedFiles,
    pairing,
  };
  return reportUnderLock(ctx, scan);
};

/** The index's tracked entries: stage 0 by path, the unmerged groups, and every tracked path. */
interface TrackedEntries {
  readonly grouped: GroupedIndex;
  readonly stage0Map: ReadonlyMap<FilePath, IndexEntry>;
  readonly trackedPaths: ReadonlySet<IndexPathKey>;
}

/** Partition the index into the stage-0 (tracked) entries and the unmerged
 *  (stage 1/2/3) groups. A conflicted path has no stage-0 entry, so it is
 *  reported only under the unmerged column. */
const trackedEntriesOf = (index: GitIndex): TrackedEntries => {
  const grouped = groupUnmergedEntriesKeyed(index);
  const stage0Map = new Map<FilePath, IndexEntry>(
    grouped.staged.map((entry) => [escapedPathOf(entry), entry]),
  );
  const trackedPaths = new Set<IndexPathKey>(grouped.staged.map(indexPathKey));
  for (const path of grouped.unmerged.keys()) trackedPaths.add(keyOfPath(path));
  return { grouped, stage0Map, trackedPaths };
};

/** What the working tree holds: every tracked file's delta, and the untracked paths. */
interface ScannedTree {
  readonly workingMap: ReadonlyMap<FilePath, WorkingTreeDelta>;
  readonly submodules: SubmoduleStates;
  readonly untracked: ReadonlyArray<FilePath>;
}

type SubmoduleStates = ReadonlyMap<FilePath, SubmoduleState>;

type DirtyCheck = readonly [FilePath, IndexEntry, WorkingTreeDelta, SubmoduleIgnore];

/** The gitlinks git's diff visits: a skip-worktree or assume-valid entry never reaches the submodule config. */
const gitlinkPathsOf = ({ stage0Map }: TrackedEntries): ReadonlyArray<FilePath> => {
  const paths: FilePath[] = [];
  for (const [path, entry] of stage0Map) {
    if (entry.mode !== FILE_MODE.GITLINK || entry.flags.skipWorktree || entry.flags.assumeValid) {
      continue;
    }
    paths.push(path);
  }
  return paths;
};

/** The scan's deltas with the given paths read as unchanged, the scan's own map left to the index refresh. */
const withoutChanges = (
  workingMap: ReadonlyMap<FilePath, WorkingTreeDelta>,
  hidden: ReadonlySet<FilePath>,
): ReadonlyMap<FilePath, WorkingTreeDelta> => {
  // Stryker disable next-line ConditionalExpression: equivalent — with nothing hidden the copy maps every delta to itself, so the result equals the input map; the guard only skips the allocation.
  if (hidden.size === 0) return workingMap;
  return new Map(
    [...workingMap].map(([path, delta]) => [
      path,
      hidden.has(path) ? { ...delta, status: 'unchanged' } : delta,
    ]),
  );
};

type SubmoduleIgnores = ReadonlyMap<FilePath, SubmoduleIgnore>;

const hiddenOf = (ignores: SubmoduleIgnores): ReadonlySet<FilePath> =>
  new Set([...ignores].filter(([, mode]) => mode === 'all').map(([path]) => path));

const dirtyChecksOf = (
  { stage0Map }: TrackedEntries,
  { workingMap }: TrackedScan,
  ignores: SubmoduleIgnores,
): ReadonlyArray<DirtyCheck> => {
  // Stryker disable next-line ConditionalExpression: equivalent — with no ignores the loop's `ignores.get` is undefined for every path and `continue`s, so it returns the same empty list; the guard only skips the walk.
  if (ignores.size === 0) return [];
  const checked: DirtyCheck[] = [];
  for (const [path, entry] of stage0Map) {
    const mode = ignores.get(path);
    if (mode === undefined || mode === 'all') continue;
    // A gitlink gone from disk is a plain deletion git never probes.
    const delta = workingMap.get(path);
    if (delta === undefined || delta.status === 'absent') continue;
    checked.push([path, entry, delta, mode]);
  }
  return checked;
};

/** git's dirty check runs over each gitlink the scan found on disk; it refuses a `.git` that leads to no repository. */
const submoduleStatesOf = async (
  ctx: Context,
  tracked: TrackedEntries,
  scan: TrackedScan,
  { refresh, ignores, untrackedFiles }: DirtyChecks,
): Promise<SubmoduleStates> => {
  const states = new Map<FilePath, SubmoduleState>();
  // git runs the checkouts' statuses one after another.
  for (const [path, entry, delta, ignore] of dirtyChecksOf(tracked, scan, ignores)) {
    const childStatus = (child: Context) =>
      statusForDirtyCheck(child, {
        refresh,
        untrackedFiles: childUntrackedFiles(untrackedFiles, ignore),
        pairing: NO_PAIRING,
      });
    states.set(path, await submoduleState(ctx, entry, delta, { childStatus, ignore }));
  }
  return states;
};

interface DirtyChecks {
  readonly refresh: boolean;
  readonly ignores: SubmoduleIgnores;
  readonly untrackedFiles: UntrackedFilesMode;
}

/** git's `is_submodule_modified` passes `-uno` down when untracked files are ignored, by flag or by the gitlink's mode. */
const childUntrackedFiles = (
  inherited: UntrackedFilesMode,
  ignore: SubmoduleIgnore,
): UntrackedFilesMode => (ignore === 'untracked' ? 'no' : inherited);

const scanTrackedTree = async (
  ctx: Context,
  index: GitIndex,
  tracked: TrackedEntries,
): Promise<TrackedScan> => {
  const tracker = createGranularityTracker(ctx.progress, STATUS_SCAN_OP, STATUS_SCAN_GRANULARITY);
  return scanTrackedEntries(ctx, index, tracked.grouped.staged, () => tracker.tick());
};

/** git's status names HEAD through `get_oid`, warning on an ambiguous HEAD and
 *  refusing a malformed core.warnAmbiguousRefs once HEAD resolves. */
const reportStatus = async (
  ctx: Context,
  {
    index,
    tracked,
    scanned,
    workDir,
    pairing,
  }: {
    readonly index: GitIndex;
    readonly tracked: TrackedEntries;
    readonly scanned: ScannedTree;
    readonly workDir: string;
    readonly pairing: StagedPairing;
  },
): Promise<StatusReport> => {
  const headId = await resolveRevisionName(ctx, HEAD_NAME);
  const headTree = headId === undefined ? undefined : await readHeadTreeEscaped(ctx);
  const { unmerged: groups } = tracked.grouped;
  const staged = withoutUnmerged(diffIndexAgainstTreeKeyed(stagedView(index), headTree), groups);
  const paired = await pairStagedRenames(ctx, staged, pairing);
  const stagedKindMap = collectStagedKinds(paired);
  const worktreePairs = await pairWorktreeRenames(
    ctx,
    { workDir, stage0Map: tracked.stage0Map, workingMap: scanned.workingMap },
    pairing,
  );
  const changes = buildChanges(stagedKindMap, scanned, headTree, tracked.stage0Map, worktreePairs);
  const unmerged = await buildUnmergedEntries(ctx, groups, workDir);
  const { untracked } = scanned;
  const clean = changes.length === 0 && untracked.length === 0 && unmerged.length === 0;
  return { changes, untracked, unmerged, clean };
};

/**
 * Untracked pass: walk the working tree (gitignore-filtered) and collect every
 * path not tracked (stage-0 or unmerged). Tracked-but-ignored entries stay
 * tracked; the ignore filter affects untracked emission only. The walk stays
 * sequential (a stateful ignore stack, and its emission order is a pinned
 * contract) — this pass never reads a leaf's stat, only its path and kind bits,
 * so it pays zero `lstat`s regardless.
 */
const scanUntracked = async (
  ctx: Context,
  index: GitIndex,
  trackedPaths: ReadonlySet<IndexPathKey>,
  mode: Exclude<UntrackedFilesMode, 'no'>,
): Promise<FilePath[]> => {
  const ignore = pruneGitlinkDirectories(
    await buildRepoIgnorePredicate(ctx, index),
    index.entries,
    mode === 'all' ? decodedPathOf : escapedPathOf,
  );
  const repositories = embeddedRepositories(ctx, index.entries);
  const untracked: FilePath[] = [];
  const options = { ignore, isNestedRepository: repositories.holds };
  const walked =
    mode === 'all'
      ? walkWorkingTree(ctx, options)
      : walkWorkingTreeForRemoval(ctx, options, (path) =>
          untracked.push(lossyView(path) as FilePath),
        );
  for await (const entry of walked) {
    if (!trackedPaths.has(keyOfPath(entry.path))) untracked.push(untrackedSpelling(entry));
  }
  return untracked.sort(comparePaths);
};

const SEPARATOR = '/';

/** A repository directory is listed as git's `-uall` porcelain lists it: with a trailing slash. */
const untrackedSpelling = ({
  path,
  isDirectory,
}: Pick<WalkWorkingTreeEntry, 'path' | 'isDirectory'>): FilePath =>
  isDirectory ? (`${path}${SEPARATOR}` as FilePath) : path;

const isIntentToAdd = (entry: IndexEntry | undefined): entry is IndexEntry =>
  entry?.flags.intentToAdd === true;

/** git's staged column never sees an intent-to-add placeholder: it is a work-tree addition. */
const stagedView = (index: GitIndex): GitIndex =>
  index.entries.some(isIntentToAdd)
    ? { ...index, entries: index.entries.filter((entry) => !isIntentToAdd(entry)) }
    : index;

/** Conflicted paths are reported only under `unmerged`, never in the staged column. */
const withoutUnmerged = (
  diff: TreeDiff,
  unmerged: ReadonlyMap<FilePath, UnmergedEntryGroup>,
): TreeDiff => ({ changes: diff.changes.filter((change) => !unmerged.has(primaryPath(change))) });

interface StagedChange {
  readonly kind: ChangeKind;
  readonly origin?: ChangedPath['origin'];
  readonly source?: BlobSide;
}

/** Staged pass: project the paired index-vs-HEAD diff onto staged kinds, keyed by each change's primary path. */
const collectStagedKinds = (staged: TreeDiff): Map<FilePath, StagedChange> => {
  const map = new Map<FilePath, StagedChange>();
  for (const change of staged.changes) map.set(primaryPath(change), toStagedChange(change));
  return map;
};

const toStagedChange = (change: DiffChange): StagedChange => {
  const kind = toStagedKind(change);
  if (change.type !== 'rename' && change.type !== 'copy') return { kind };
  return {
    kind,
    origin: { path: change.oldPath, score: similarityPercent(change.similarity) },
    source: { id: change.oldId, mode: change.oldMode },
  };
};

/**
 * Merge the staged and working passes into one record per changed path. A path is
 * changed when it has a staged kind or a non-`unchanged` working status; clean
 * tracked files drop out. Records are byte-ordered by path.
 */
const buildChanges = (
  stagedKindMap: ReadonlyMap<FilePath, StagedChange>,
  { workingMap, submodules }: Pick<ScannedTree, 'workingMap' | 'submodules'>,
  headTree: FlatTree | undefined,
  stage0Map: ReadonlyMap<FilePath, IndexEntry>,
  worktreePairs: ReadonlyArray<WorktreePair>,
): ChangedPath[] => {
  const paths = new Set<FilePath>(stagedKindMap.keys());
  for (const [path, delta] of workingMap) {
    if (unstagedKindOf(delta, submodules.get(path), stage0Map.get(path)) !== undefined) {
      paths.add(path);
    }
  }
  const changes = [...paths].map((path) =>
    buildChangedPath(
      path,
      stagedKindMap.get(path),
      workingMap.get(path),
      headTree,
      stage0Map.get(path),
      submodules.get(path),
    ),
  );
  return mergeWorktreePairs(changes, worktreePairs)
    .sort((a, b) => comparePaths(a.path, b.path))
    .map(viewOfChange);
};

/** A record's paths as the caller reads them: an escaped byte decodes as git's lossy view does. */
const viewOfChange = (change: ChangedPath): ChangedPath => ({
  ...change,
  path: viewOfEscaped(change.path),
  ...(change.origin !== undefined && {
    origin: { ...change.origin, path: viewOfEscaped(change.origin.path) },
  }),
});

/**
 * Fold git's work-tree rename pairs into the records: the destination reports the pair with the
 * source's index blob on both its head and index sides; the source loses its work-tree deletion.
 */
const mergeWorktreePairs = (
  changes: ChangedPath[],
  pairs: ReadonlyArray<WorktreePair>,
): ChangedPath[] => {
  if (pairs.length === 0) return changes;
  const byDestination = new Map(pairs.map((pair) => [pair.path, pair]));
  const sources = new Set(pairs.filter(({ kind }) => kind === 'renamed').map((p) => p.origin.path));
  return changes.flatMap((change) => {
    const pair = byDestination.get(change.path);
    if (pair !== undefined) return [pairedRecord(change, pair)];
    if (!sources.has(change.path)) return [change];
    const { unstaged: _consumed, ...rest } = change;
    return rest.staged === undefined ? [] : [rest];
  });
};

const pairedRecord = (
  change: ChangedPath,
  { kind, origin, source }: WorktreePair,
): ChangedPath => ({
  ...change,
  unstaged: kind,
  origin,
  head: source,
  index: source,
});

/** A gitlink whose checkout holds changes is modified in the working tree though its commit did not move; a file in its place keeps its kind. */
const unstagedKindOf = (
  delta: WorkingTreeDelta,
  checked: SubmoduleState | undefined,
  indexEntry: IndexEntry | undefined,
): ChangeKind | undefined => {
  if (isIntentToAdd(indexEntry) && delta.status !== 'absent') return 'added';
  const kind = toUnstagedKind(delta.status);
  if (kind !== undefined || checked === undefined) return kind;
  return checked.trackedChanges || checked.untrackedChanges ? 'modified' : undefined;
};

/** Whether a row's HEAD or index side is a gitlink: only those carry git's submodule field. */
const submoduleOf = (
  head: { readonly mode: string } | undefined,
  indexEntry: IndexEntry | undefined,
): ChangedPath['submodule'] => {
  if (head?.mode !== FILE_MODE.GITLINK && indexEntry?.mode !== FILE_MODE.GITLINK) return undefined;
  // A gitlink whose checkout moved is always probed, so only rows the probe skipped reach here.
  return {
    commitChanged: false,
    trackedChanges: false,
    untrackedChanges: false,
  };
};

/**
 * Build one `ChangedPath`: the staged/unstaged kinds plus the `head` (HEAD tree),
 * `index` (stage-0 entry), and `worktree` (working comparison) sides. Each side is
 * populated whenever it exists, independent of which axis flagged the change — so
 * the record reconstructs a porcelain v2 ordinary line directly.
 */
const buildChangedPath = (
  path: FilePath,
  staged: StagedChange | undefined,
  delta: WorkingTreeDelta | undefined,
  headTree: FlatTree | undefined,
  indexEntry: IndexEntry | undefined,
  checked: SubmoduleState | undefined,
): ChangedPath => {
  const placeholder = isIntentToAdd(indexEntry);
  const present = delta !== undefined && delta.status !== 'absent';
  const head =
    staged?.source ??
    headTree?.entries.get(path) ??
    (placeholder && !present ? indexEntry : undefined);
  const unstaged = delta === undefined ? undefined : unstagedKindOf(delta, checked, indexEntry);
  const submodule = checked ?? submoduleOf(head, indexEntry);
  return {
    path,
    ...(staged !== undefined && { staged: staged.kind }),
    ...(unstaged !== undefined && { unstaged }),
    ...(head !== undefined && { head: { id: head.id, mode: head.mode } }),
    ...(indexEntry !== undefined &&
      !(placeholder && present) && { index: { id: indexEntry.id, mode: indexEntry.mode } }),
    ...(delta?.worktreeMode !== undefined && { worktree: { mode: delta.worktreeMode } }),
    ...(staged?.origin !== undefined && { origin: staged.origin }),
    ...(submodule !== undefined && { submodule }),
  };
};

/**
 * Project an index-vs-HEAD `DiffChange` onto a staged `ChangeKind`. A kind change
 * is `type-changed` (git `T`); a same-blob mode difference is `mode-changed`; a
 * content change is `modified`; a paired rename or copy keeps its own kind.
 */
export const toStagedKind = (change: DiffChange): ChangeKind => {
  if (change.type === 'add') return 'added';
  if (change.type === 'delete') return 'deleted';
  if (change.type === 'rename') return 'renamed';
  if (change.type === 'copy') return 'copied';
  if (change.type === 'type-change') return 'type-changed';
  if (change.type === 'modify' && change.oldId === change.newId) return 'mode-changed';
  return 'modified';
};

/**
 * Project a working-tree comparison onto the unstaged `ChangeKind`: `absent` is
 * git's ` D`, the type/mode/content variants map 1:1, and `unchanged` yields no
 * unstaged change.
 */
export const toUnstagedKind = (status: WorkingTreeComparison): ChangeKind | undefined => {
  if (status === 'absent') return 'deleted';
  if (status === 'type-changed') return 'type-changed';
  if (status === 'mode-changed') return 'mode-changed';
  if (status === 'modified') return 'modified';
  return undefined;
};

const conflictStage = (entry: IndexEntry): BlobSide => ({ id: entry.id, mode: entry.mode });

/**
 * Build the unmerged entries, carrying the conflict state, the present per-stage
 * blobs, and the conflicted file's on-disk mode (`worktree`, git's `mW`; omitted
 * when the file is absent). A conflicted path has no stage-0 entry, so it is
 * absent from the working-tree pass and its mode is read here — git's `mW`: the
 * stat under the donor rule (no content hash). The result is byte-ordered by
 * path: `groupUnmergedEntries` preserves the order of the index (whose entries
 * are required to be byte-sorted, a git index invariant), and fanning the
 * per-path `lstat`s through the `ioBound` bucket does not disturb that —
 * `boundedMap` returns results in INPUT order regardless of completion order.
 */
const buildUnmergedEntries = async (
  ctx: Context,
  groups: ReadonlyMap<FilePath, UnmergedEntryGroup>,
  workDir: string,
): Promise<UnmergedEntry[]> => {
  const probe = { workDir, executableBit: await readExecutableBitTrust(ctx) };
  return boundedMapFor(ctx, 'ioBound', [...groups], async ([path, group]) => {
    const worktreeMode = await readWorktreeMode(ctx, probe, path, unmergedModeDonor(group));
    return {
      kind: classifyUnmerged(group),
      path: viewOfEscaped(path),
      ...(group.stage1 && { base: conflictStage(group.stage1) }),
      ...(group.stage2 && { ours: conflictStage(group.stage2) }),
      ...(group.stage3 && { theirs: conflictStage(group.stage3) }),
      ...(worktreeMode !== undefined && { worktree: { mode: worktreeMode } }),
    };
  });
};

interface WorktreeProbe {
  readonly workDir: string;
  readonly executableBit: ExecutableBitTrust;
}

/** The conflicted file's git mode (the stat under the donor rule), or `undefined` when it is absent or a directory, as git's `mW` reads 000000. */
const readWorktreeMode = async (
  ctx: Context,
  { workDir, executableBit }: WorktreeProbe,
  path: FilePath,
  donor: FileMode | undefined,
): Promise<FileMode | undefined> => {
  // A lossy name reads as absent, with no fs call naming it.
  if (hasEscapedBytes(path)) return undefined;
  const stat = await ctx.fs.lstat(joinPath(workDir, path)).catch(() => undefined);
  if (stat === undefined || stat.isDirectory) return undefined;
  return indexModeFromStat(stat, donor, executableBit);
};
