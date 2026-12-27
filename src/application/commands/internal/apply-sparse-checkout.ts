/**
 * The sparse-checkout apply engine — re-shapes the working tree to match a
 * `SparseMatcher`, operating on the current index (which already holds the
 * whole tree). Used by the `sparseCheckout` command's `set` / `add` /
 * `reapply` / `disable` actions.
 *
 * Layering: this is command-internal machinery — it depends on
 * `acquireIndexLock` (a `commands/internal` member), so it lives here, not
 * under `primitives/` (a primitive importing `commands/` breaks the hexagonal
 * dependency rule).
 */

import { sortByPath } from '../../../domain/diff/index.js';
import { errorDataCode } from '../../../domain/error-data-code.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import { withSkipWorktree } from '../../../domain/git-index/index-entry.js';
import {
  escapedPathOf,
  type IndexPathKey,
  indexPathKey,
  isLossy,
} from '../../../domain/git-index/index-path-key.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../../domain/git-index/stage-zero-rewrite.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import { FILE_MODE } from '../../../domain/objects/index.js';
import { FilePath } from '../../../domain/objects/object-id.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import type { FileStat } from '../../../ports/file-system.js';
import { applyChangesetWithAttributes } from '../../primitives/apply-changeset.js';
import type { Changeset, ChangesetEntry } from '../../primitives/compute-changeset.js';
import { clearSkipWorktreeFromPresentFilesUnder } from '../../primitives/internal/clear-skip-worktree-from-present-files.js';
import { isAbsent, lstatIfPresent, lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { createIgnoreSession } from '../../primitives/internal/ignore-evaluator.js';
import type { IndexMtime } from '../../primitives/internal/is-entry-stat-clean.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import {
  pruneEmptiedDirectories,
  type SurvivingDirectories,
} from '../../primitives/internal/prune-emptied-directories.js';
import { attributeBlobLookup } from '../../primitives/internal/read-gitattributes.js';
import { readDirectoryForRemoval } from '../../primitives/internal/read-work-tree-directory.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';
import { withEntryKinds } from '../../primitives/internal/sparse-entry-kinds.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import {
  createTrackedRawProbe,
  type TrackedRawProbe,
} from '../../primitives/internal/tracked-raw-names.js';
import { createUptodateJudge } from '../../primitives/internal/verify-uptodate.js';
import { readIndex, readRawIndex } from '../../primitives/read-index.js';
import type { SparseConfig } from '../../primitives/read-sparse-config.js';
import { acquireIndexLock } from './index-update.js';

export interface ApplySparseCheckoutOpts {
  /** `undefined` ⇒ "include everything" (the `disable` path). */
  readonly matcher: SparseMatcher | undefined;
  /** Overwrite locally-modified files the matcher would now exclude. */
  readonly force?: boolean;
  /** Cone mode only: whether the cone holds a directory. */
  readonly inConeDirectory?: (directory: string) => boolean;
  /** The sparse config in force when the verb started: git reads the index before `set` records the mode. Absent: the config now. */
  readonly startConfig?: SparseConfig;
}

/** The index as the verb's start config reads it; without one, as every other reader does. */
const readIndexUnder = async (
  ctx: Context,
  startConfig: SparseConfig | undefined,
): Promise<GitIndex> =>
  startConfig === undefined
    ? readIndex(ctx)
    : clearSkipWorktreeFromPresentFilesUnder(ctx, await readRawIndex(ctx), startConfig);

export interface ApplySparseCheckoutResult {
  /** Files written into the working tree. */
  readonly materialized: number;
  /** Files deleted from the working tree. */
  readonly removed: number;
  /** Excludees git's up-to-date check left in place (skip-worktree NOT set). */
  readonly retained: ReadonlyArray<FilePath>;
  /** Unmerged paths left despite the patterns; absent when none. */
  readonly unmerged?: ReadonlyArray<FilePath>;
  /** Directories outside the cone kept for the untracked content they hold, in git's raw-byte order of `<dir>/`. */
  readonly untrackedDirectories?: ReadonlyArray<FilePath>;
}

/** An excluded entry paired with whether its working-tree file is on disk. */
interface ExcludedEntry {
  readonly entry: StageZeroEntry;
  /** Result of the single `ctx.fs.exists` check from the partition step. */
  readonly present: boolean;
}

/** A stage-0 index entry partitioned by the matcher's verdict. */
interface Partitioned {
  /** In-pattern entries — materialised, skip-worktree cleared. */
  readonly included: ReadonlyArray<StageZeroEntry>;
  /** Out-of-pattern entries that are clean (or forced) — removable. */
  readonly removable: ReadonlyArray<ExcludedEntry>;
  /** Out-of-pattern entries with uncommitted edits — retained, left on disk. */
  readonly retained: ReadonlyArray<StageZeroEntry>;
  /** Out-of-pattern entries that already carry the bit — git's, never verified. */
  readonly alreadyFlagged: ReadonlyArray<StageZeroEntry>;
}

const isIncluded = (matcher: SparseMatcher | undefined, entry: IndexEntry): boolean =>
  matcher === undefined ? true : matcher(escapedPathOf(entry));

/**
 * A gitlink is never compared with its directory's content: git removes it by `rmdir`, so a populated one stays.
 * A directory standing where a file is tracked is never up to date, so the file is kept as a local change.
 */
const isDirtyEntry = async (
  judge: ReturnType<typeof createUptodateJudge>,
  absPath: string,
  entry: IndexEntry,
  stat: FileStat | typeof BEHIND_FILE,
): Promise<boolean> => {
  if (stat === BEHIND_FILE) return true;
  if (entry.mode === FILE_MODE.GITLINK) return false;
  return stat.isDirectory || judge(entry, absPath, stat);
};

/** `path`, plus `pathBytes` only for a lossy entry — a lossy entry never aliases its UTF-8 twin. */
const changesetPathOf = (entry: IndexEntry): Pick<ChangesetEntry, 'path' | 'pathBytes'> => ({
  path: entry.path,
  ...(entry.pathBytes === undefined ? {} : { pathBytes: entry.pathBytes }),
});

/** A leading component that is not a directory: git's up-to-date check cannot compare, so the entry is kept. */
const BEHIND_FILE = Symbol('behind-file');

/** What stands at `absPath`: its stat, `undefined` when absent, {@link BEHIND_FILE} under a non-directory. */
const lstatBehindLeadingFile = async (
  ctx: Context,
  absPath: string,
): Promise<FileStat | typeof BEHIND_FILE | undefined> => {
  try {
    return await lstatIfPresent(ctx.fs, absPath);
  } catch (err) {
    if (errorDataCode(err) === 'NOT_A_DIRECTORY') return BEHIND_FILE;
    throw err;
  }
};

/**
 * Partition stage-0 entries. An excluded entry whose working-tree file exists
 * and is dirty is retained unless `force`; otherwise it is removable. The
 * single no-follow probe result for each excluded path (a dangling link is
 * present) is threaded onto the removable entry so `buildChangeset` need not re-check the same path.
 */
const partition = async (
  ctx: Context,
  workdir: string,
  entries: ReadonlyArray<StageZeroEntry>,
  opts: ApplySparseCheckoutOpts,
  indexMtime: IndexMtime | undefined,
): Promise<Partitioned> => {
  const included: StageZeroEntry[] = [];
  const removable: ExcludedEntry[] = [];
  const retained: StageZeroEntry[] = [];
  const alreadyFlagged: StageZeroEntry[] = [];
  const judge = createUptodateJudge(ctx, indexMtime);
  for (const entry of entries) {
    if (isIncluded(opts.matcher, entry)) {
      included.push(entry);
      continue;
    }
    if (entry.flags.skipWorktree) {
      alreadyFlagged.push(entry);
      continue;
    }
    if (isLossy(entry)) {
      removable.push({ entry, present: false });
      continue;
    }
    const absPath = joinPath(workdir, entry.path);
    const stat = await lstatBehindLeadingFile(ctx, absPath);
    const dirty = stat !== undefined && (await isDirtyEntry(judge, absPath, entry, stat));
    if (dirty && opts.force !== true) retained.push(entry);
    else removable.push({ entry, present: stat !== undefined && stat !== BEHIND_FILE });
  }
  return { included, removable, retained, alreadyFlagged };
};

/** A `delete` changeset entry for an excluded file currently on disk. */
const deleteEntry = (entry: IndexEntry): ChangesetEntry => ({
  kind: 'delete',
  ...changesetPathOf(entry),
  mode: entry.mode,
  id: undefined,
  previousId: entry.id,
  previousMode: entry.mode,
});

/** An `add` changeset entry for an included file currently absent from disk. */
const addEntry = (entry: IndexEntry): ChangesetEntry => ({
  kind: 'add',
  ...changesetPathOf(entry),
  mode: entry.mode,
  id: entry.id,
  previousId: undefined,
  previousMode: undefined,
});

/** A `noop` changeset entry — the file already matches its desired state. */
const noopEntry = (entry: IndexEntry): ChangesetEntry => ({
  kind: 'noop',
  ...changesetPathOf(entry),
  mode: entry.mode,
  id: entry.id,
  previousId: entry.id,
  previousMode: entry.mode,
});

/** An included entry's changeset entry, and the leading component that kept it from being written, if one did. */
interface IncludedChange {
  readonly change: ChangesetEntry;
  readonly obstruction?: string;
}

/** What git prints, as one warning, when re-included entries met a file or link on their leading path. */
const ALREADY_PRESENT_HEADER =
  'The following paths were already present and thus not updated despite sparse patterns:\n';
const REAPPLY_HINT =
  '\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.';

/**
 * An included entry is `noop` when it was not skip-worktree (git writes only an entry it re-includes, so an
 * absent one stays absent), when anything stands at its path (a dangling link counts) or when a file or link
 * stands on its leading path, else `add`; a lossy one is never probed, its decoded name being another file.
 */
const includedChange = async (
  ctx: Context,
  workdir: string,
  scanner: LeadingPathScanner,
  entry: IndexEntry,
): Promise<IncludedChange> => {
  if (!entry.flags.skipWorktree) return { change: noopEntry(entry) };
  if (isLossy(entry)) return { change: addEntry(entry) };
  if ((await lstatIfReachable(ctx.fs, joinPath(workdir, entry.path))) !== undefined) {
    return { change: noopEntry(entry) };
  }
  const blocker = await scanner.obstructingLeadingComponent(entry.path);
  if (blocker === undefined) return { change: addEntry(entry) };
  return { change: noopEntry(entry), obstruction: blocker.path };
};

const warnAlreadyPresent = (ctx: Context, obstructions: ReadonlyArray<string>): void => {
  if (obstructions.length === 0) return;
  ctx.logger?.warn?.(
    `${ALREADY_PRESENT_HEADER}${obstructions.map((component) => `\t${component}\n`).join('')}${REAPPLY_HINT}`,
  );
};

/**
 * Build the changeset that re-shapes the working tree: `delete` every
 * removable excluded file still on disk, `add` every included file currently
 * absent, `noop` everything else. Removable entries reuse the existence
 * result the partition step already computed; only included entries are
 * stat-checked here, never a lossy one. Warns once, as git does, for the
 * included entries a leading file or link kept from being written.
 */
const buildChangeset = async (
  ctx: Context,
  workdir: string,
  part: Partitioned,
): Promise<Changeset> => {
  const entries: ChangesetEntry[] = [];
  for (const { entry, present } of part.removable) {
    entries.push(present ? deleteEntry(entry) : noopEntry(entry));
  }
  const scanner = createLeadingPathScanner(ctx);
  const obstructions: string[] = [];
  for (const entry of part.included) {
    const { change, obstruction } = await includedChange(ctx, workdir, scanner, entry);
    entries.push(change);
    if (obstruction !== undefined) obstructions.push(obstruction);
  }
  warnAlreadyPresent(ctx, obstructions);
  const stats = { add: 0, update: 0, delete: 0, noop: 0 };
  for (const e of entries) stats[e.kind] += 1;
  return { entries, stats };
};

/** An included entry — skip-worktree always cleared (a stale bit is dropped). */
const clearSkipWorktree = (entry: StageZeroEntry): StageZeroEntry =>
  entry.flags.skipWorktree ? { ...entry, flags: { ...entry.flags, skipWorktree: false } } : entry;

/** git's entering entry: the cache entry it holds, the bit cleared, the stat of the file it wrote. */
const enteringEntry = (held: StageZeroEntry, written: StageZeroEntry): StageZeroEntry => ({
  ...written,
  flags: { ...held.flags, skipWorktree: false },
});

/**
 * Assemble the post-apply index entry list: included entries take their
 * fresh post-write record when `applyChangeset` wrote them, otherwise their
 * prior record with skip-worktree cleared; removable excludees become
 * skip-worktree; retained excludees stay on disk so their skip-worktree bit
 * is cleared — `status` must see the now-present dirty file.
 */
const assembleEntries = (
  part: Partitioned,
  writtenEntries: ReadonlyArray<StageZeroEntry>,
): ReadonlyArray<StageZeroEntry> => {
  const writtenByPath = new Map<IndexPathKey, StageZeroEntry>();
  for (const entry of writtenEntries) writtenByPath.set(indexPathKey(entry), entry);
  const out: StageZeroEntry[] = [];
  for (const entry of part.included) {
    const written = writtenByPath.get(indexPathKey(entry));
    out.push(written === undefined ? clearSkipWorktree(entry) : enteringEntry(entry, written));
  }
  for (const { entry } of part.removable) out.push(withSkipWorktree(entry));
  for (const entry of part.retained) out.push(clearSkipWorktree(entry));
  out.push(...part.alreadyFlagged);
  return out;
};

const NOTHING_SURVIVES: SurvivingDirectories = new Set();

/**
 * git hands every entry that gains the bit to its unlink, so an absent one still has its directory
 * pruned; a lossy entry's decoded name is another file, and unlink stops at a symlinked leading path.
 */
const absentNewlyFlagged = async (
  ctx: Context,
  part: Partitioned,
): Promise<ReadonlyArray<string>> => {
  const scanner = createLeadingPathScanner(ctx);
  // Stryker disable next-line ArrayDeclaration: equivalent — a seeded top-level name has no parent directory, so the prune schedules nothing for it
  const paths: string[] = [];
  for (const { entry, present } of part.removable) {
    if (present || isLossy(entry)) continue;
    if (!(await scanner.hasSymlinkedLeadingPath(entry.path))) paths.push(entry.path);
  }
  return paths;
};

/** Every distinct path holding a non-stage-0 entry, in index order. */
const unmergedPathsOf = (entries: ReadonlyArray<IndexEntry>): ReadonlyArray<FilePath> => {
  const paths = new Set<FilePath>();
  for (const entry of entries) if (!isStageZero(entry)) paths.add(entry.path);
  return [...paths];
};

/** The first directory on `path`'s leading path that `inCone` rejects, if any. */
const highestOutsideCone = (
  path: string,
  inCone: (directory: string) => boolean,
): string | undefined => {
  // Stryker disable next-line StringLiteral: equivalent — searching for "" yields the root, which every cone holds, so the walk only adds one pass
  let slash = path.indexOf('/');
  while (slash !== -1) {
    const directory = path.slice(0, slash);
    if (!inCone(directory)) return directory;
    slash = path.indexOf('/', slash + 1);
  }
  return undefined;
};

/** Directories wholly outside the cone whose entries all carry the bit, in git's index order of `<dir>/`. */
const candidateDirectories = (
  entries: ReadonlyArray<IndexEntry>,
  inCone: (directory: string) => boolean,
): ReadonlyArray<string> => {
  const allFlagged = new Map<string, boolean>();
  for (const entry of entries) {
    const directory = highestOutsideCone(escapedPathOf(entry), inCone);
    // Never written to disk; its decoded spelling is another directory.
    if (directory === undefined || hasEscapedBytes(directory)) continue;
    allFlagged.set(directory, (allFlagged.get(directory) ?? true) && entry.flags.skipWorktree);
  }
  const flagged = [...allFlagged].filter(([, all]) => all).map(([directory]) => directory);
  return sortByPath(flagged, (directory) => FilePath.from(`${directory}/`));
};

type IgnoredCheck = (path: string, isDirectory: boolean) => Promise<boolean>;

const ignoredCheckOf = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<IgnoredCheck> => {
  const session = await createIgnoreSession(ctx, undefined, { entries });
  return async (path, isDirectory) =>
    (await session.match(FilePath.from(path), isDirectory)).verdict === 'ignored';
};

/** Whether `directory` holds an untracked file, link or nested repository that no exclude covers, or a name that cannot be judged. */
const holdsUntracked = async (
  ctx: Context,
  workdir: string,
  directory: string,
  isIgnored: IgnoredCheck,
  tracked: ReadonlySet<string>,
): Promise<boolean> => {
  const listing = await readDirectoryForRemoval(ctx.fs, joinPath(workdir, directory));
  // A raw name is kept whatever a rule says of it, so only the directory is asked about.
  if (listing.raw.length > 0 && !(await isIgnored(directory, true))) return true;
  for (const child of listing.entries) {
    const path = `${directory}/${child.name}`;
    if (!child.isDirectory && tracked.has(path)) continue;
    if (await isIgnored(path, child.isDirectory)) continue;
    if (!child.isDirectory) return true;
    const nestedGit = await lstatIfReachable(ctx.fs, joinPath(workdir, `${path}/.git`));
    if (nestedGit !== undefined) return true;
    if (await holdsUntracked(ctx, workdir, path, isIgnored, tracked)) return true;
  }
  return false;
};

interface CleanEnv {
  readonly ctx: Context;
  readonly workdir: string;
  readonly scanner: LeadingPathScanner;
  readonly ignoredCheck: () => Promise<IgnoredCheck>;
  readonly tracked: () => ReadonlySet<string>;
  readonly holdsTrackedRaw: TrackedRawProbe;
}

const lazily = <T>(make: () => Promise<T>): (() => Promise<T>) => {
  let made: Promise<T> | undefined;
  return () => {
    made ??= make();
    return made;
  };
};

const memoized = <T>(make: () => T): (() => T) => {
  let made: { readonly value: T } | undefined;
  return () => {
    made ??= { value: make() };
    return made.value;
  };
};

/** Whether `path` leads to a directory once its links are followed; a dangling link or a file does not. */
const leadsToDirectory = async (ctx: Context, path: string): Promise<boolean> => {
  try {
    return (await ctx.fs.stat(path)).isDirectory;
  } catch (error) {
    if (isAbsent(error)) return false;
    throw error;
  }
};

/** git empties the directory a link points at and keeps the link: its recursive removal follows the top-level link. */
const emptyBehindLink = async (env: CleanEnv, directory: string): Promise<void> => {
  const at = joinPath(env.workdir, directory);
  if (!(await leadsToDirectory(env.ctx, at))) return;
  for (const child of await env.ctx.fs.readdir(at)) {
    await env.ctx.fs.rmRecursive(joinPath(env.workdir, `${directory}/${child.name}`));
  }
};

const holdsContentToKeep = async (env: CleanEnv, directory: string): Promise<boolean> =>
  (await env.holdsTrackedRaw(joinPath(env.workdir, directory))) ||
  holdsUntracked(env.ctx, env.workdir, directory, await env.ignoredCheck(), env.tracked());

/**
 * Removes `directory` unless it holds untracked content, and answers whether it kept it. git's walk
 * lists nothing untracked behind a link, so a directory reached through one is always removed.
 */
const cleanDirectory = async (env: CleanEnv, directory: string): Promise<boolean> => {
  const stat = await lstatIfReachable(env.ctx.fs, joinPath(env.workdir, directory));
  if (stat?.isSymbolicLink === true) {
    await emptyBehindLink(env, directory);
    return false;
  }
  if (stat?.isDirectory !== true) return false;
  const behindLink = await env.scanner.hasSymlinkedLeadingPath(FilePath.from(directory));
  if (!behindLink && (await holdsContentToKeep(env, directory))) return true;
  await env.ctx.fs.rmRecursive(joinPath(env.workdir, directory));
  return false;
};

/** Removes the directories outside the cone that hold nothing untracked; returns those it kept. */
const cleanSparseDirectories = async (
  ctx: Context,
  workdir: string,
  entries: ReadonlyArray<IndexEntry>,
  inCone: ((directory: string) => boolean) | undefined,
): Promise<ReadonlyArray<FilePath>> => {
  if (inCone === undefined || entries.some((entry) => entry.flags.stage !== 0)) return [];
  const env: CleanEnv = {
    ctx,
    workdir,
    scanner: createLeadingPathScanner(ctx),
    ignoredCheck: lazily(() => ignoredCheckOf(ctx, entries)),
    holdsTrackedRaw: createTrackedRawProbe(ctx, workdir, async () => entries),
    tracked: memoized(() => new Set<string>(entries.map(escapedPathOf))),
  };
  const kept: FilePath[] = [];
  for (const directory of candidateDirectories(entries, inCone)) {
    if (await cleanDirectory(env, directory)) kept.push(FilePath.from(directory));
  }
  return kept;
};

/**
 * Re-shape the working tree to match `opts.matcher` and rewrite the index
 * with skip-worktree bits. Runs under `acquireIndexLock`; the index is read
 * inside the lock. Returns the materialised / removed / retained counts.
 */
export const applySparseCheckout = async (
  ctx: Context,
  opts: ApplySparseCheckoutOpts,
): Promise<ApplySparseCheckoutResult> => {
  const workdir = requireWorkTree(ctx, 'sparse-checkout');
  const lock = await acquireIndexLock(ctx);
  try {
    const index = await readIndexUnder(ctx, opts.startConfig);
    const merged = index.entries.filter(isStageZero);
    // Stryker disable next-line StringLiteral: equivalent — the label only names a missing work tree, which requireWorkTree above already refused
    const judging = await withEntryKinds(ctx, 'sparse-checkout', opts.matcher, [merged]);
    const part = await partition(
      ctx,
      workdir,
      merged,
      { ...opts, matcher: judging },
      index.indexMtime,
    );
    const changeset = await buildChangeset(ctx, workdir, part);
    const applied = await applyChangesetWithAttributes(
      ctx,
      { changeset, force: true, workdir },
      { kind: 'index-first', index: attributeBlobLookup(merged) },
    );
    await pruneEmptiedDirectories(
      ctx,
      workdir,
      await absentNewlyFlagged(ctx, part),
      NOTHING_SURVIVES,
    );
    const newEntries = assembleEntries(part, applied.writtenEntries);
    const committed = rewriteStageZero(index.entries, () => newEntries);
    await lock.commit(committed, 'update');
    const untrackedDirectories = await cleanSparseDirectories(
      ctx,
      workdir,
      committed,
      opts.inConeDirectory,
    );
    const unmerged = unmergedPathsOf(index.entries);
    return {
      materialized: applied.written,
      removed: applied.deleted,
      retained: part.retained.map((entry) => entry.path),
      ...(unmerged.length > 0 ? { unmerged } : {}),
      ...(untrackedDirectories.length === 0 ? {} : { untrackedDirectories }),
    };
  } finally {
    await lock.release();
  }
};
