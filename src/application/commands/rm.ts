/**
 * `rm` porcelain — remove tracked paths from the index (and the working tree
 * unless `cached`), faithful to `git rm`. Before removing, the same safety valve
 * `git rm` runs (`check_local_mod`) refuses paths whose removal would lose
 * un-recoverable changes, unless `force` (or, per category, `cached`) overrides.
 * The resulting index + tree read back (via `git ls-files --stage` /
 * `git write-tree`) match canonical git; raw index bytes differ only by per-host
 * stat-cache fields.
 *
 * @writes
 *   surface: rm
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 */
import {
  pathspecNoMatch,
  rmLocalModifications,
  rmRecursiveWithoutR,
  rmStagedAndLocalChanges,
  rmStagedChanges,
} from '../../domain/commands/error.js';
import type { FlatTreeEntry } from '../../domain/diff/flat-tree.js';
import { TsgitError } from '../../domain/error.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import type { IndexPathKey } from '../../domain/git-index/index-path-key.js';
import {
  escapedPathOf,
  indexPathKey,
  isLossy,
  keyOfPath,
} from '../../domain/git-index/index-path-key.js';
import { NO_PARSER_OFFSET } from '../../domain/git-index/path-validator.js';
import {
  type ResolveUndoRecord,
  resolveUndoRecordOf,
} from '../../domain/git-index/resolve-undo.js';
import type { StatCheck } from '../../domain/git-index/stat-check.js';
import { emptyPathspec } from '../../domain/index.js';
import { encodeEscaped } from '../../domain/objects/encoding.js';
import type { ExecutableBitTrust } from '../../domain/objects/file-mode.js';
import { FILE_MODE } from '../../domain/objects/index.js';
import type { FilePath, ObjectId } from '../../domain/objects/object-id.js';
import { MATCH_LEVEL, type MatchLevel } from '../../domain/pathspec/wildcard.js';
import { gitmodulesNotStaged, gitmodulesUnmerged } from '../../domain/submodule/error.js';
import type { Context } from '../../ports/context.js';
import {
  compareAndRefresh,
  compareWorkingTreeDelta,
  isWorkingTreeModified,
} from '../primitives/compare-working-tree-entry.js';
import { warnPastConfigFault } from '../primitives/internal/config-fault.js';
import { editConfigFile } from '../primitives/internal/config-lock.js';
import { lstatIfPresent } from '../primitives/internal/fs-probes.js';
import { indexEntryFromStat } from '../primitives/internal/index-entry-from-stat.js';
import { indexPathRulesOf } from '../primitives/internal/index-path-rules.js';
import { joinPath } from '../primitives/internal/join-working-tree-path.js';
import { pruneEmptiedDirectories } from '../primitives/internal/prune-emptied-directories.js';
import type { AttributeProvider } from '../primitives/internal/read-gitattributes.js';
import { buildCheckinAttributeProvider } from '../primitives/internal/read-gitattributes.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../primitives/internal/symlinked-leading-path.js';
import {
  type GitmodulesRow,
  gitmodulesRowAt,
  parseWorkingGitmodules,
} from '../primitives/parse-gitmodules.js';
import { readExecutableBitTrust } from '../primitives/read-executable-bit-trust.js';
import { readHeadTreeEscaped } from '../primitives/read-head-tree.js';
import { readIndex } from '../primitives/read-index.js';
import { readStatCheck } from '../primitives/read-stat-check.js';
import { removeConfigSectionInText } from '../primitives/update-config-sections.js';
import { writeObject } from '../primitives/write-object.js';
import { acquireIndexLock } from './internal/index-update.js';
import {
  type PositivePathspec,
  resolveCommandPathspec,
  trackPositives,
} from './internal/pathspec-intake.js';
import { rawFileOnDisk } from './internal/raw-file-on-disk.js';
import { assertOperationalRepository, requireWorkTree } from './internal/repo-state.js';
import {
  absorbGitDirs,
  type ChildStatus,
  type GitlinkLocalModification,
  gitlinkLocalModification,
} from './internal/submodule-absorb.js';
import { validateRows } from './internal/submodule-rows.js';
import { readRecordedGitmodules, readWorkingGitmodules } from './internal/submodule-state.js';
import { removeDirectory, removeFile } from './internal/working-tree.js';
import { BEFORE_REMOVAL, statusForDirtyCheck } from './status.js';

const GITMODULES_FILE = '.gitmodules' as FilePath;
const GITMODULES_EDIT_SKIPPED = '.gitmodules could not be edited and is left as it stands';

export interface RmOptions {
  readonly cached?: boolean;
  /** Override the safety valve (`-f`) — remove even staged / locally-modified paths. */
  readonly force?: boolean;
  /** Allow a pathspec to remove a whole directory (`-r`); without it, git refuses. */
  readonly recursive?: boolean;
}

export interface RmResult {
  readonly removed: ReadonlyArray<FilePath>;
}

/**
 * Remove the given paths from the index (and from the working tree unless
 * `cached: true`). Refuses when a path isn't tracked, matches `git rm`'s default.
 */
export const rm = async (
  ctx: Context,
  paths: ReadonlyArray<string>,
  opts: RmOptions = {},
): Promise<RmResult> => {
  await assertOperationalRepository(ctx);
  const workDir = requireWorkTree(ctx, 'rm');
  if (paths.length === 0) throw emptyPathspec();
  const { matcher, positives } = resolveCommandPathspec(ctx, paths);
  const lock = await acquireIndexLock(ctx);
  try {
    const index = await readIndex(ctx).catch((err: unknown) => {
      if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') {
        return {
          entries: [] as ReadonlyArray<IndexEntry>,
          indexMtime: undefined as GitIndex['indexMtime'],
        };
      }
      throw err;
    });
    const byPath = groupByPath(index.entries);
    const removed: FilePath[] = [];
    const removedKeys: IndexPathKey[] = [];
    const removedGroups: ReadonlyArray<IndexEntry>[] = [];
    const tracker = trackPositives(matcher, positives);
    for (const [key, stages] of byPath) {
      const [first] = stages as readonly [IndexEntry, ...IndexEntry[]];
      if (tracker.observe(escapedPathOf(first)).matched) {
        removed.push(first.path);
        removedKeys.push(key);
        removedGroups.push(stages);
      }
    }
    enforcePositiveLevels(positives, tracker.highest(), opts.recursive === true);
    const removedEntries = removedGroups.flat().filter(isStageZero);
    const gitmodules = await guardRemoval(ctx, workDir, index, removedEntries, opts);
    for (const key of removedKeys) byPath.delete(key);
    if (!opts.cached) {
      const edited = await removeFromWorkTree(ctx, workDir, removedGroups, gitmodules);
      if (edited !== undefined) byPath.set(keyOfPath(GITMODULES_FILE), [edited]);
    }
    await lock.commit(Array.from(byPath.values()).flat(), 'update', {
      resolveUndo: resolvedRecordsOf(removedGroups),
    });
    return { removed };
  } finally {
    await lock.release();
  }
};

/**
 * git's `cmd_rm` preparations, in git's order: the `.gitmodules` staging check, then (unless
 * the index alone changes) the absorption of every embedded repository, then the safety valve.
 */
export const guardRemoval = async (
  ctx: Context,
  workDir: string,
  index: {
    readonly entries: ReadonlyArray<IndexEntry>;
    readonly indexMtime?: GitIndex['indexMtime'];
  },
  removed: ReadonlyArray<IndexEntry>,
  opts: RmOptions,
): Promise<Gitmodules> => {
  await enforceGitmodulesStaged(ctx, index.entries, index.indexMtime, removed);
  const scanner = createLeadingPathScanner(ctx);
  const gitlinks = removed.filter(isGitlinkEntry).map((entry) => entry.path);
  const gitmodules = await readGitmodules(ctx, workDir, index.entries, gitlinks, opts);
  if (!opts.cached) await absorbGitDirs(ctx, scanner, gitlinks, gitmodules.rows);
  if (opts.force !== true) {
    await enforceSafetyValve(ctx, scanner, removed, opts.cached === true, index.indexMtime);
  }
  return gitmodules;
};

const isGitlinkEntry = (entry: IndexEntry): boolean =>
  entry.mode === FILE_MODE.GITLINK && !isLossy(entry);

/** Remove the working-tree side of the matched entries; the staged `.gitmodules` it edited, if any. */
const removeFromWorkTree = async (
  ctx: Context,
  workDir: string,
  removedGroups: ReadonlyArray<ReadonlyArray<IndexEntry>>,
  gitmodules: Gitmodules,
): Promise<IndexEntry | undefined> => {
  const entries = removedGroups
    .map(([first]) => first as IndexEntry)
    .filter((entry) => !isLossy(entry));
  await removeWorkingTree(ctx, workDir, entries, gitmodules);
  return dropGitmodulesSections(ctx, workDir, entries.filter(isGitlinkEntry), gitmodules);
};

interface Gitmodules {
  /** The working file's text, `undefined` when there is none to edit. */
  readonly text: string | undefined;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  /** git's `Cannot change unmerged .gitmodules`: a working file the index holds unmerged, refused once a submodule's directory went. */
  readonly refusesEdit: boolean;
}

const NOTHING_TO_EDIT: Gitmodules = { text: undefined, rows: [], refusesEdit: false };

/**
 * `.gitmodules` as git consults it when a gitlink leaves the working tree: the rows from the
 * working file, else the recorded blob, none while it is unmerged; the working text for the
 * section edit. `cached` neither absorbs nor edits, so it reads nothing.
 */
const readGitmodules = async (
  ctx: Context,
  workDir: string,
  entries: ReadonlyArray<IndexEntry>,
  gitlinks: ReadonlyArray<FilePath>,
  opts: RmOptions,
): Promise<Gitmodules> => {
  if (gitlinks.length === 0 || opts.cached === true) return NOTHING_TO_EDIT;
  const unmerged = entries.some((entry) => entry.path === GITMODULES_FILE && !isStageZero(entry));
  if (unmerged) {
    const present = await ctx.fs.exists(joinPath(workDir, GITMODULES_FILE));
    return { text: undefined, rows: [], refusesEdit: present };
  }
  const text = await readWorkingGitmodules(ctx, workDir);
  const rows =
    text === undefined ? await readRecordedGitmodules(ctx, entries) : parseWorkingGitmodules(text);
  return { text, rows, refusesEdit: false };
};

/** The files met since the previous submodule, and the submodule that ends them; the last run has none. */
interface RemovalRun {
  readonly files: ReadonlyArray<IndexEntry>;
  readonly submodule: IndexEntry | undefined;
}

const removalRunsOf = (entries: ReadonlyArray<IndexEntry>): ReadonlyArray<RemovalRun> => {
  const submoduleAt = entries.flatMap((entry, at) => (isGitlinkEntry(entry) ? [at] : []));
  return [...submoduleAt, entries.length].map((end, run, ends) => ({
    files: entries.slice((ends[run - 1] ?? -1) + 1, end),
    submodule: entries[end],
  }));
};

/**
 * git prunes the directories each file empties and never those above a submodule, so a run's
 * files are pruned before its submodule goes. A submodule whose `.gitmodules` cannot be edited
 * refuses right after its directory went, as git does.
 */
const removeWorkingTree = async (
  ctx: Context,
  workDir: string,
  entries: ReadonlyArray<IndexEntry>,
  gitmodules: Gitmodules,
): Promise<void> => {
  for (const { files, submodule } of removalRunsOf(entries)) {
    await removeFiles(ctx, workDir, files);
    if (submodule === undefined) continue;
    await removeSubmodule(ctx, workDir, submodule.path).catch(ignoreAlreadyGone);
    assertEditable(gitmodules);
  }
};

/** git reads the working `.gitmodules` whole before it drops a section: an unmerged one, an update mode it refuses or a key without a value stops there. */
const assertEditable = ({ text, rows, refusesEdit }: Gitmodules): void => {
  if (refusesEdit) throw gitmodulesUnmerged();
  if (text !== undefined) validateRows(rows);
};

const removeFiles = async (
  ctx: Context,
  workDir: string,
  files: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  for (const file of files) await removeFile(ctx, file.path).catch(ignoreAlreadyGone);
  const paths = files.map((file) => file.path);
  await pruneEmptiedDirectories(ctx, workDir, paths, new Set<string>());
};

/** FILE_NOT_FOUND is the only tolerable error: the working path is already gone. */
const ignoreAlreadyGone = (err: unknown): void => {
  if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return;
  throw err;
};

/** An uninitialized submodule has no directory; git removes only its index entry. */
const removeSubmodule = async (ctx: Context, workDir: string, path: FilePath): Promise<void> => {
  const directory = joinPath(workDir, path);
  if ((await lstatIfPresent(ctx.fs, directory)) === undefined) return;
  await removeDirectory(ctx, path);
};

/**
 * git refuses to touch a gitlink while the working `.gitmodules` differs by content from
 * its staged entry: the section edit would otherwise stage changes nobody reviewed.
 */
const enforceGitmodulesStaged = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
  indexMtime: GitIndex['indexMtime'],
  removed: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  if (!removed.some((entry) => entry.mode === FILE_MODE.GITLINK)) return;
  const staged = entries.find((entry) => isStageZero(entry) && entry.path === GITMODULES_FILE);
  if (staged === undefined) return;
  const provider = await buildCheckinAttributeProvider(ctx);
  const delta = await compareWorkingTreeDelta(ctx, staged, provider, indexMtime);
  if (delta.status === 'modified') throw gitmodulesNotStaged();
};

/**
 * git drops the `.gitmodules` section of each removed submodule and stages the result;
 * a file without a matching section is left alone, and so is an absent one.
 */
const dropGitmodulesSections = async (
  ctx: Context,
  workDir: string,
  gitlinks: ReadonlyArray<IndexEntry>,
  { text, rows }: Gitmodules,
): Promise<IndexEntry | undefined> => {
  const sections = gitlinks.flatMap(({ path }) => gitmodulesRowAt(rows, path) ?? []);
  if (text === undefined || sections.length === 0) return undefined;
  const file = joinPath(workDir, GITMODULES_FILE);
  const edit = await warnPastConfigFault(ctx, GITMODULES_EDIT_SKIPPED, () =>
    editConfigFile(ctx, file, (current) => sections.reduce(removeSection, current)),
  );
  const edited = edit?.after;
  if (edited === undefined) return undefined;
  await assertNotLinked(ctx, file);
  const id = (await writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: encodeEscaped(edited),
  })) as ObjectId;
  return indexEntryFromStat(await ctx.fs.lstat(file), FILE_MODE.REGULAR, id, GITMODULES_FILE);
};

/**
 * The edit followed the link, so what would be staged is a regular file. git refuses the
 * path instead, its index untouched.
 */
const assertNotLinked = async (ctx: Context, file: string): Promise<void> => {
  if (!(await ctx.fs.lstat(file)).isSymbolicLink) return;
  indexPathRulesOf(ctx).validateIndexPath(GITMODULES_FILE, NO_PARSER_OFFSET, FILE_MODE.SYMLINK);
};

const removeSection = (text: string, row: GitmodulesRow): string =>
  removeConfigSectionInText(text, `submodule.${row.name}`);

/** Every stage of a path, in index order, so an unmerged path stays whole. */
export const groupByPath = (
  entries: ReadonlyArray<IndexEntry>,
): Map<IndexPathKey, ReadonlyArray<IndexEntry>> => {
  const byPath = new Map<IndexPathKey, IndexEntry[]>();
  for (const entry of entries) {
    const key = indexPathKey(entry);
    const stages = byPath.get(key);
    if (stages === undefined) byPath.set(key, [entry]);
    else stages.push(entry);
  }
  return byPath;
};

const isStageZero = (entry: IndexEntry): boolean => entry.flags.stage === 0;

/** The unmerged paths the rm removed, so `git ls-files --resolve-undo` can bring them back. */
const resolvedRecordsOf = (
  removedGroups: ReadonlyArray<ReadonlyArray<IndexEntry>>,
): ReadonlyArray<ResolveUndoRecord> =>
  removedGroups.filter((stages) => !stages.every(isStageZero)).map(resolveUndoRecordOf);

/**
 * git rm's per-pathspec check, in argument order: each positive must match a
 * tracked path, and one that only reaches paths beneath a directory is a
 * directory removal git refuses without `-r`.
 */
const enforcePositiveLevels = (
  positives: ReadonlyArray<PositivePathspec>,
  highest: ReadonlyArray<MatchLevel>,
  recursive: boolean,
): void => {
  positives.forEach((positive, i) => {
    const level = highest[i] ?? MATCH_LEVEL.NONE;
    if (level === MATCH_LEVEL.NONE) throw pathspecNoMatch(positive.spelling);
    if (level === MATCH_LEVEL.RECURSIVE && !recursive) throw rmRecursiveWithoutR(positive.spelling);
  });
};

/**
 * `git rm`'s `check_local_mod` valve. Validates every matched entry up front and
 * removes nothing if any path is refused. A path whose working file is absent is
 * never refused (the deletion is the goal). For a present file:
 * `staged` = index `(id, mode)` differs from HEAD; `local` = working file differs
 * from the index entry. `--cached` (`cached`) suppresses the staged-only and
 * local-only categories but not the combined one — faithful to git.
 */
interface LocalModCategories {
  readonly both: ReadonlyArray<FilePath>;
  readonly stagedOnly: ReadonlyArray<FilePath>;
  readonly localOnly: ReadonlyArray<FilePath>;
}

interface ValveDeps {
  readonly scanner: LeadingPathScanner;
  readonly provider: AttributeProvider;
  readonly indexMtime: GitIndex['indexMtime'];
  readonly childStatus: ChildStatus;
  readonly executableBit: ExecutableBitTrust;
  readonly statCheck: StatCheck;
}

const RAW_VERDICTS = { absent: 'vanished', same: 'clean', other: 'modified' } as const;

/** The decoded path of a raw entry is absent, or another file: judged by it, the staged content would go unasked. */
const rawLocalModificationOf = async (
  ctx: Context,
  entry: IndexEntry,
): Promise<GitlinkLocalModification> => {
  const file = { path: escapedPathOf(entry), id: entry.id, mode: entry.mode };
  return RAW_VERDICTS[await rawFileOnDisk(ctx, requireWorkTree(ctx, 'rm'), file)];
};

/**
 * git's `check_local_mod` on one entry: a gitlink is judged as `bad_to_remove_submodule`
 * does, a file by its working copy against the index; a path already gone is skipped.
 */
const localModificationOf = async (
  ctx: Context,
  { scanner, provider, indexMtime, childStatus, executableBit, statCheck }: ValveDeps,
  entry: IndexEntry,
): Promise<GitlinkLocalModification> => {
  if (entry.mode === FILE_MODE.GITLINK) {
    return gitlinkLocalModification(ctx, scanner, entry, childStatus);
  }
  if (isLossy(entry)) return rawLocalModificationOf(ctx, entry);
  const scope = {
    provider,
    scanner,
    executableBit,
    statCheck,
    ...(indexMtime !== undefined && { indexMtime }),
  };
  const { delta } = await compareAndRefresh(ctx, entry, scope);
  if (delta.status === 'absent') return 'vanished';
  return isWorkingTreeModified(delta.status) ? 'modified' : 'clean';
};

const valveDepsOf = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  indexMtime: GitIndex['indexMtime'],
): Promise<ValveDeps> => {
  const provider = await buildCheckinAttributeProvider(ctx);
  const childStatus: ChildStatus = (child) => statusForDirtyCheck(child, BEFORE_REMOVAL);
  const executableBit = await readExecutableBitTrust(ctx);
  const statCheck = await readStatCheck(ctx);
  return { scanner, provider, indexMtime, childStatus, executableBit, statCheck };
};

/** `rm --cached` of a placeholder loses nothing: its content was never added, so git never refuses it. */
const dropsPlaceholderOnly = (entry: IndexEntry, cached: boolean): boolean =>
  cached && entry.flags.intentToAdd;

/** Classify entries by modification category for the safety valve. */
const classifyEntries = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  entries: ReadonlyArray<IndexEntry>,
  head: ReadonlyMap<FilePath, FlatTreeEntry>,
  cached: boolean,
  indexMtime: GitIndex['indexMtime'],
): Promise<LocalModCategories> => {
  const deps = await valveDepsOf(ctx, scanner, indexMtime);
  const both: FilePath[] = [];
  const stagedOnly: FilePath[] = [];
  const localOnly: FilePath[] = [];
  for (const entry of entries) {
    if (dropsPlaceholderOnly(entry, cached)) continue;
    const verdict = await localModificationOf(ctx, deps, entry);
    if (verdict === 'vanished') continue;
    const local = verdict === 'modified';
    const staged = isStaged(head, entry);
    if (staged && local) both.push(entry.path);
    else if (staged && !cached) stagedOnly.push(entry.path);
    else if (local && !cached) localOnly.push(entry.path);
  }
  return { both, stagedOnly, localOnly };
};

const enforceSafetyValve = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  entries: ReadonlyArray<IndexEntry>,
  cached: boolean,
  indexMtime: GitIndex['indexMtime'],
): Promise<void> => {
  const head = await headTreeEntries(ctx);
  const { both, stagedOnly, localOnly } = await classifyEntries(
    ctx,
    scanner,
    entries,
    head,
    cached,
    indexMtime,
  );
  // Precedence: surface the strongest required override first (`both` needs `-f`).
  if (both.length > 0) throw rmStagedAndLocalChanges(both);
  if (stagedOnly.length > 0) throw rmStagedChanges(stagedOnly);
  if (localOnly.length > 0) throw rmLocalModifications(localOnly);
};

const isStaged = (head: ReadonlyMap<FilePath, FlatTreeEntry>, entry: IndexEntry): boolean => {
  const headEntry = head.get(escapedPathOf(entry));
  // Absent from HEAD (newly added / never committed) counts as staged, as does a
  // blob-id or mode difference.
  return headEntry === undefined || headEntry.id !== entry.id || headEntry.mode !== entry.mode;
};

// An unborn HEAD (no commits yet) has no tree — every entry is then staged.
const headTreeEntries = async (ctx: Context): Promise<ReadonlyMap<FilePath, FlatTreeEntry>> =>
  (await readHeadTreeEscaped(ctx))?.entries ?? new Map();
