/**
 * Single source of truth for "is this index entry dirty in the working tree?".
 *
 * Compares the working file at `entry.path` against the entry's `(id, mode)`:
 * `absent` when no working file exists, `type-changed` when the file kind differs
 * (file↔symlink, git's `T`), `modified` when the content hash differs, `mode-changed`
 * when only the mode (exec bit) differs with identical content, else `unchanged`.
 * Content is hashed via the uncapped `serializeAndHash` core (never the size-capped
 * `hashBlob` write path), so a read-only comparison never throws on a large working
 * file. Symlink content is its target (`readlink`), not the followed file.
 *
 * A gitlink is compared as git's `ce_compare_gitlink` does: a directory is
 * `modified` when the commit checked out there differs from the entry's, and
 * `unchanged` when it matches or when no commit can be read; a file or symlink at
 * its path is `type-changed`. A matching gitlink is never refreshed.
 *
 * Consumed by `status` (which reads the richer `compareWorkingTreeDelta`) and by
 * `rm` / `stash` / clean-work-tree / apply-merge (the local-modification valve,
 * which read the `compareWorkingTreeEntry` enum projection).
 *
 * `compareWorkingTreeDelta` accepts an optional index-file mtime (the racy-guard
 * reference point for the `ie_match_stat` stat-cache short-circuit). Only
 * `status` supplies it; every other consumer keeps reading and hashing.
 */
import { isSameKind } from '../../domain/diff/mode-kind.js';
import { TsgitError } from '../../domain/error.js';
import { cheatsUptodate, type IndexEntry } from '../../domain/git-index/index-entry.js';
import { isLossy } from '../../domain/git-index/index-path-key.js';
import type { StatCheck } from '../../domain/git-index/stat-check.js';
import { encodeEscaped } from '../../domain/objects/encoding.js';
import {
  type ExecutableBitTrust,
  FILE_MODE,
  type FileMode,
  indexModeFromStat,
} from '../../domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../domain/objects/object-id.js';
import type { Context } from '../../ports/context.js';
import type { FileStat } from '../../ports/file-system.js';
import { convertToGit } from './internal/convert-blob.js';
import { probeGitlinkCheckout } from './internal/gitlink-head.js';
import { withStatData } from './internal/index-entry-from-stat.js';
import {
  type IndexMtime,
  isEntryStatClean,
  matchesStatData,
  type RacyContentCheck,
} from './internal/is-entry-stat-clean.js';
import { joinPath } from './internal/join-working-tree-path.js';
import { lazily } from './internal/lazily.js';
import {
  type AttributeProvider,
  buildCheckinAttributeProvider,
} from './internal/read-gitattributes.js';
import { assertBigFileThresholdValid } from './internal/repo-settings-gate.js';
import { requireWorkTree } from './internal/repo-state.js';
import { serializeAndHash } from './internal/serialize-and-hash.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from './internal/symlinked-leading-path.js';
import { readExecutableBitTrust } from './read-executable-bit-trust.js';
import { readStatCheck } from './read-stat-check.js';
import { readEolSettings, resolveConversion } from './resolve-conversion.js';
import { resolveFilterDriver, streamsThroughFilter } from './resolve-filter-driver.js';

export type WorkingTreeComparison =
  'absent' | 'unchanged' | 'modified' | 'type-changed' | 'mode-changed';

/**
 * A working-tree comparison plus the working file's mode (`mW`). `worktreeMode`
 * is what `git status --porcelain=v2` reports for the worktree side; it is
 * present whenever a working file exists and omitted only when the file is
 * `absent`. There is no working blob oid — the file need not be in the object
 * store, so git itself prints no `hW`.
 */
export interface WorkingTreeDelta {
  readonly status: WorkingTreeComparison;
  readonly worktreeMode?: FileMode;
}

/**
 * Whether a working-tree comparison represents a present-but-differing file —
 * the "modified variant" set git's local-modification valve refuses to clobber.
 * `absent` (gone) and `unchanged` (clean) are excluded; everything else
 * (`modified`, `type-changed`, `mode-changed`) is a local modification.
 */
export const isWorkingTreeModified = (comparison: WorkingTreeComparison): boolean =>
  comparison !== 'unchanged' && comparison !== 'absent';

/** No attribute sources: a caller without a provider still gets `core.autocrlf`. */
const EMPTY_PROVIDER: AttributeProvider = {
  sourcesForPath: async () => ({ sources: [], macros: new Map() }),
};

/**
 * The worktree bytes as git hashes them (`ce_compare_data`): through the path's
 * conversion, never writing an object and never raising a safecrlf refusal.
 * Conversion context — git validates every `[filter "<d>"].required` when it
 * actually clean-converts a path, and dies where `convert_to_git` does.
 * Symlinks are never converted — callers guard this.
 */
export const convertedWorktreeBytes = async (
  ctx: Context,
  provider: AttributeProvider,
  entry: IndexEntry,
  raw: Uint8Array,
  filterDriversConfigured: boolean | undefined,
): Promise<Uint8Array> => {
  const settings = await readEolSettings(ctx);
  const conversion = await resolveConversion(ctx, provider, entry.path, settings, {
    eagerSectionValidation: true,
    ...(filterDriversConfigured !== undefined && { filterDriversConfigured }),
  });
  const converted = await convertToGit(ctx, {
    path: entry.path,
    bytes: raw,
    conversion,
    route: 'compare',
    settings,
    indexBlob: entry.id,
  });
  return converted.bytes;
};

/**
 * The verdicts reachable from the stat fields alone, before any content read.
 * `undefined` means the stat cannot settle it and the caller must hash.
 * Gitlinks never reach it: they are compared by the commit checked out at their path.
 */
const statOnlyVerdict = (
  entry: IndexEntry,
  stat: FileStat,
  worktreeMode: FileMode,
  scope: ResolvedScope,
): WorkingTreeDelta | undefined => {
  // A file↔symlink kind change is git's `T`, decided on mode alone — no hash
  // needed and the content is meaningless across kinds.
  if (!isSameKind(worktreeMode, entry.mode)) return { status: 'type-changed', worktreeMode };
  // git's `ie_match_stat`: a placeholder was never added, so it never matches its
  // work-tree file — whatever the file holds, nothing is read or clean-filtered.
  if (entry.flags.intentToAdd) return { status: 'modified', worktreeMode };
  if (scope.indexMtime === undefined) return undefined;
  // Stat-cache short-circuit (`ie_match_stat`): only armed when the caller
  // supplies the index file's own mtime, the racy guard's reference point.
  if (isEntryStatClean(entry, stat, scope.indexMtime, scope.statCheck)) {
    return { status: worktreeMode === entry.mode ? 'unchanged' : 'mode-changed', worktreeMode };
  }
  // Size settles the verdict without a read on the armed, non-racy path — as
  // git does: a working file whose size differs from the staged stat cannot
  // carry the staged raw bytes, and git reports it modified without running
  // the clean filter (measured: a size-changing edit under a malformed
  // `[filter *].required` leaves `git status` at exit 0).
  // A recorded size of 0 says the stat was never taken (read-tree, cacheinfo),
  // so git's `ie_modified` does not trust the size and compares content.
  if (!stat.isSymbolicLink && entry.fileSize !== 0 && entry.fileSize >>> 0 !== stat.size >>> 0) {
    return { status: 'modified', worktreeMode };
  }
  return undefined;
};

/** The path's driver, as git's `index_fd` weighs it: an attribute-engaged
 *  malformed driver refuses here, before any content read. */
const streamsThroughDriver = async (
  ctx: Context,
  provider: AttributeProvider | undefined,
  path: FilePath,
  filterDriversConfigured: boolean | undefined,
): Promise<boolean> =>
  filterDriversConfigured !== false &&
  provider !== undefined &&
  streamsThroughFilter(await resolveFilterDriver(ctx, provider, path));

/**
 * git's `index_fd` reads `core.bigFileThreshold` before hashing a regular
 * file it does not stream through a required filter. Only the
 * stat-cache-armed comparison reaches a hash where git does; an unarmed one
 * hashes files git's stat cache would have settled.
 */
const readThresholdBeforeHashing = async (
  ctx: Context,
  entry: IndexEntry,
  stat: FileStat,
  indexMtime: IndexMtime | undefined,
  provider: AttributeProvider | undefined,
  filterDriversConfigured: boolean | undefined,
): Promise<void> => {
  if (indexMtime === undefined || stat.isSymbolicLink) return;
  if (await streamsThroughDriver(ctx, provider, entry.path, filterDriversConfigured)) return;
  await assertBigFileThresholdValid(ctx);
};

/** What the comparison may consult beyond the entry itself. */
export interface ComparisonScope {
  readonly provider?: AttributeProvider;
  readonly indexMtime?: IndexMtime;
  /** `false` when the caller knows no `[filter "<d>"]` section exists, so no driver is looked up. */
  readonly filterDriversConfigured?: boolean;
  /** The scan's shared leading-path memo; a comparison outside a scan builds its own. */
  readonly scanner?: LeadingPathScanner;
  /** core.fileMode, resolved once per scan; a comparison outside a scan reads it. */
  readonly executableBit?: ExecutableBitTrust;
  /** core.trustCtime / core.checkStat, resolved once per scan; a comparison outside a scan reads it. */
  readonly statCheck?: StatCheck;
  /** git's `CE_MATCH_IGNORE_VALID`: `verify_uptodate` judges an assume-valid entry by its stat like any other. */
  readonly ignoreAssumeValid?: true;
}

type ResolvedScope = ComparisonScope & {
  readonly executableBit: ExecutableBitTrust;
  readonly statCheck: StatCheck;
};

/**
 * A comparison verdict plus, when the file is content-identical yet its stat
 * data drifted, the entry carrying the fresh stat data (git's refresh).
 */
export interface RefreshedComparison<E extends IndexEntry = IndexEntry> {
  readonly delta: WorkingTreeDelta;
  readonly refreshed?: E;
  /**
   * A plain directory stands at a non-gitlink path. git's `check_removed` reads it as removed
   * (the delta is `absent`), while `verify_uptodate` counts it as a change; this lets the
   * overwrite check tell it from a path that is simply gone.
   */
  readonly directoryInPlace?: true;
}

/** A comparison scope from optional parts; a loop passes its one scanner so every entry shares the leading-path memo. */
export const scopeOf = (
  provider?: AttributeProvider,
  indexMtime?: IndexMtime,
  scanner?: LeadingPathScanner,
): ComparisonScope => ({
  ...(provider !== undefined && { provider }),
  ...(indexMtime !== undefined && { indexMtime }),
  ...(scanner !== undefined && { scanner }),
});

const compareContent = async (
  ctx: Context,
  entry: IndexEntry,
  absPath: string,
  stat: FileStat,
  worktreeMode: FileMode,
  scope: ComparisonScope,
): Promise<WorkingTreeDelta> => {
  await readThresholdBeforeHashing(
    ctx,
    entry,
    stat,
    scope.indexMtime,
    scope.provider,
    scope.filterDriversConfigured,
  );
  const raw = await readWorkingBytes(ctx, absPath, stat);
  // The file exists (lstat succeeded) but cannot be read — never report an
  // unverifiable file as `unchanged`; git's failed `index_path` reads changed.
  if (raw === undefined) return { status: 'modified', worktreeMode };
  // Symlink targets are always hashed raw.
  const content = stat.isSymbolicLink
    ? raw
    : await convertedWorktreeBytes(
        ctx,
        scope.provider ?? EMPTY_PROVIDER,
        entry,
        raw,
        scope.filterDriversConfigured,
      );
  const { id } = await serializeAndHash(ctx, { type: 'blob', id: '' as ObjectId, content });
  // Content dominates: a changed blob is `modified` regardless of mode. Only a
  // same-blob mode difference (exec bit) is `mode-changed`.
  if (id !== entry.id) return { status: 'modified', worktreeMode };
  return { status: worktreeMode === entry.mode ? 'unchanged' : 'mode-changed', worktreeMode };
};

/**
 * The commit checked out at a gitlink as git's `ce_compare_gitlink` reads it, or
 * `undefined` when git would find none: no repository there, one it cannot open,
 * or one without a resolvable HEAD.
 */
export const checkedOutHead = async (
  ctx: Context,
  path: FilePath,
): Promise<ObjectId | undefined> => {
  const checkout = await probeGitlinkCheckout(ctx, path);
  if (checkout.kind !== 'repository') return undefined;
  try {
    return await checkout.head();
  } catch (err) {
    // git reads the HEAD it can and treats a repository it refuses to open as having none.
    if (err instanceof TsgitError) return undefined;
    throw err;
  }
};

const compareGitlink = async (
  ctx: Context,
  entry: IndexEntry,
  stat: FileStat,
  scope: ResolvedScope,
): Promise<WorkingTreeDelta> => {
  if (!stat.isDirectory)
    return {
      status: 'type-changed',
      worktreeMode: indexModeFromStat(stat, FILE_MODE.GITLINK, scope.executableBit),
    };
  const head = await checkedOutHead(ctx, entry.path);
  const status = head === undefined || head === entry.id ? 'unchanged' : 'modified';
  return { status, worktreeMode: FILE_MODE.GITLINK };
};

/**
 * Entries git's refresh leaves alone: unmerged, assume-valid, sparse, and a matching
 * gitlink — `refresh_cache_ent` returns it without marking it up to date or filling
 * its stat data. A placeholder never compares unchanged, so it never reaches here.
 */
const shouldRefresh = (entry: IndexEntry, stat: FileStat, check: StatCheck): boolean =>
  entry.mode !== FILE_MODE.GITLINK &&
  entry.flags.stage === 0 &&
  !entry.flags.assumeValid &&
  !entry.flags.skipWorktree &&
  !matchesStatData(entry, stat, check);

export const compareFile = async (
  ctx: Context,
  entry: IndexEntry,
  absPath: string,
  stat: FileStat,
  scope: ResolvedScope,
): Promise<WorkingTreeDelta> => {
  const worktreeMode = indexModeFromStat(stat, entry.mode, scope.executableBit);
  const settled = statOnlyVerdict(entry, stat, worktreeMode, scope);
  return settled ?? (await compareContent(ctx, entry, absPath, stat, worktreeMode, scope));
};

/**
 * git's `has_symlink_leading_path`: a path below a symlinked directory is deleted. A
 * leading directory that cannot be read reads `absent`, as its leaf `lstat` already does.
 */
const belowSymlinkedDirectory = (
  ctx: Context,
  entry: IndexEntry,
  scope: ComparisonScope,
): Promise<boolean> =>
  (scope.scanner ?? createLeadingPathScanner(ctx))
    .hasSymlinkedLeadingPath(entry.path)
    .catch(() => true);

const isResolved = (scope: ComparisonScope): scope is ResolvedScope =>
  scope.executableBit !== undefined && scope.statCheck !== undefined;

// A caller walking many entries resolves the policy once; only a bare scope pays the copy.
const resolveScope = async (ctx: Context, scope: ComparisonScope): Promise<ResolvedScope> =>
  isResolved(scope)
    ? scope
    : {
        ...scope,
        executableBit: scope.executableBit ?? (await readExecutableBitTrust(ctx)),
        statCheck: scope.statCheck ?? (await readStatCheck(ctx)),
      };

/**
 * git's `CE_VALID`: once the stat cache is armed an assume-valid entry is trusted over any
 * work-tree change — a mode, a kind, a directory, a missing path — without a probe or a read.
 */
export const isTrusted = (entry: IndexEntry, scope: ComparisonScope): boolean =>
  entry.flags.assumeValid && scope.indexMtime !== undefined && scope.ignoreAssumeValid !== true;

const withoutAssumeValid = (entry: IndexEntry): IndexEntry => ({
  ...entry,
  flags: { ...entry.flags, assumeValid: false },
});

/**
 * git's `verify_uptodate` on an assume-valid or skip-worktree entry: refresh leaves its stat
 * data stale, so `ie_match_stat` calls any drift of the stat fields git compares a change
 * without reading the content.
 */
export const isStaleCheatingEntry = (
  entry: IndexEntry,
  stat: FileStat,
  check: StatCheck,
): boolean => cheatsUptodate(entry) && !matchesStatData(entry, stat, check);

const staleCheatingStatDelta = (
  entry: IndexEntry,
  stat: FileStat,
  scope: ResolvedScope,
): WorkingTreeDelta | undefined => {
  if (!isStaleCheatingEntry(entry, stat, scope.statCheck)) return undefined;
  const worktreeMode = indexModeFromStat(stat, entry.mode, scope.executableBit);
  return {
    status: isSameKind(worktreeMode, entry.mode) ? 'modified' : 'type-changed',
    worktreeMode,
  };
};

const compareJudgedByStat = async (
  ctx: Context,
  entry: IndexEntry,
  absPath: string,
  stat: FileStat,
  scope: ResolvedScope,
): Promise<WorkingTreeDelta> =>
  staleCheatingStatDelta(entry, stat, scope) ??
  (await compareFile(ctx, withoutAssumeValid(entry), absPath, stat, scope));

const compareOccupant = (
  ctx: Context,
  entry: IndexEntry,
  absPath: string,
  stat: FileStat,
  scope: ResolvedScope,
): Promise<WorkingTreeDelta> => {
  if (entry.mode === FILE_MODE.GITLINK) return compareGitlink(ctx, entry, stat, scope);
  if (scope.ignoreAssumeValid === true)
    return compareJudgedByStat(ctx, entry, absPath, stat, scope);
  return compareFile(ctx, entry, absPath, stat, scope);
};

/**
 * The comparison plus its refresh verdict, from the single `lstat` the
 * comparison already took — no second stat, no extra read.
 */
export const compareAndRefresh = async <E extends IndexEntry>(
  ctx: Context,
  entry: E,
  scope: ComparisonScope = {},
): Promise<RefreshedComparison<E>> => {
  if (isTrusted(entry, scope)) return { delta: { status: 'unchanged', worktreeMode: entry.mode } };
  if (isLossy(entry)) return { delta: { status: 'absent' } };
  const absPath = joinPath(requireWorkTree(ctx, 'compareWorkingTreeEntry'), entry.path);
  if (await belowSymlinkedDirectory(ctx, entry, scope)) return { delta: { status: 'absent' } };
  const stat = await ctx.fs.lstat(absPath).catch(() => undefined);
  if (stat === undefined) return { delta: { status: 'absent' } };
  if (stat.isDirectory && entry.mode !== FILE_MODE.GITLINK) {
    return { delta: { status: 'absent' }, directoryInPlace: true };
  }
  const resolved = await resolveScope(ctx, scope);
  const delta = await compareOccupant(ctx, entry, absPath, stat, resolved);
  if (delta.status === 'unchanged' && shouldRefresh(entry, stat, resolved.statCheck)) {
    return { delta, refreshed: withStatData(entry, stat) };
  }
  return { delta };
};

export const compareWorkingTreeDelta = async (
  ctx: Context,
  entry: IndexEntry,
  provider?: AttributeProvider,
  indexMtime?: IndexMtime,
): Promise<WorkingTreeDelta> =>
  (await compareAndRefresh(ctx, entry, scopeOf(provider, indexMtime))).delta;

/** The working bytes git would hash — a symlink's target, a file's content —
 *  or `undefined` when the path cannot be read. */
const readWorkingBytes = async (
  ctx: Context,
  absPath: string,
  stat: FileStat,
): Promise<Uint8Array | undefined> => {
  try {
    return stat.isSymbolicLink
      ? encodeEscaped(await ctx.fs.readlink(absPath))
      : await ctx.fs.read(absPath);
  } catch {
    return undefined;
  }
};

/**
 * Enum projection over {@link compareWorkingTreeDelta} — the dirtiness verdict
 * without the mode. Consumed by the local-modification valve (`rm`, `stash`,
 * clean-work-tree, apply-merge) where only the status matters.
 */
export const compareWorkingTreeEntry = async (
  ctx: Context,
  entry: IndexEntry,
  provider?: AttributeProvider,
  indexMtime?: IndexMtime,
): Promise<WorkingTreeComparison> =>
  (await compareWorkingTreeDelta(ctx, entry, provider, indexMtime)).status;

/** git's racy branch of ie_match_stat: content decides, checkin attributes built once per checker. */
export const racyContentMatcher = (ctx: Context): RacyContentCheck => {
  const provider = lazily(() => buildCheckinAttributeProvider(ctx));
  const executableBit = lazily(() => readExecutableBitTrust(ctx));
  const statCheck = lazily(() => readStatCheck(ctx));
  return async (entry, absPath, stat) => {
    const { status } = await compareFile(ctx, entry, absPath, stat, {
      ...scopeOf(await provider()),
      executableBit: await executableBit(),
      statCheck: await statCheck(),
    });
    return !isWorkingTreeModified(status);
  };
};
