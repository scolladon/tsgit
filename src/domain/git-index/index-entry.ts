import type { FileMode, FilePath, ObjectId } from '../objects/index.js';
import type { IndexPath } from './index-path-key.js';
import type { StageZeroEntry } from './stage-zero-rewrite.js';

export interface IndexEntryFlags {
  readonly assumeValid: boolean;
  readonly stage: 0 | 1 | 2 | 3;
  /** Index v3 extended flag — the path is intentionally absent from the working tree. */
  readonly skipWorktree: boolean;
  /** Index v3 extended flag — `git add -N` placeholder. Modelled for faithful round-tripping. */
  readonly intentToAdd: boolean;
}

/** The common case — a freshly staged, materialised, stage-0 entry. */
export const STAGE0_FLAGS: IndexEntryFlags & { readonly stage: 0 } = {
  assumeValid: false,
  stage: 0,
  skipWorktree: false,
  intentToAdd: false,
};

export interface IndexEntry {
  readonly ctimeSeconds: number;
  readonly ctimeNanoseconds: number;
  readonly mtimeSeconds: number;
  readonly mtimeNanoseconds: number;
  readonly dev: number;
  readonly ino: number;
  readonly mode: FileMode;
  readonly uid: number;
  readonly gid: number;
  readonly fileSize: number;
  readonly id: ObjectId;
  readonly flags: IndexEntryFlags;
  readonly path: FilePath;
  /**
   * Raw path bytes, present only when `path` does not re-encode to them (a
   * non-UTF-8 name). Writers emit them verbatim. A fresh copy, never a view
   * on the index buffer; read-only by contract, as parsed entries are shared
   * through the index cache. Anything that changes `path` must drop or
   * recompute it.
   */
  readonly pathBytes?: Uint8Array;
}

/**
 * git's `verify_uptodate_1`: CE_VALID and CE_SKIP_WORKTREE entries are trusted
 * as up to date without a stat, so a writer that replaces one must re-check it.
 */
export const cheatsUptodate = (entry: IndexEntry): boolean =>
  entry.flags.assumeValid || entry.flags.skipWorktree;

export interface IndexExtension {
  readonly signature: string;
  readonly data: Uint8Array;
}

/**
 * One entry of the index's `TREE` (cache-tree) extension — git's
 * pre-computed record of the tree object a span of the index would produce,
 * kept to short-circuit `write-tree` and `status`. Entries nest
 * depth-first: the root entry's `path` is the empty string (it represents
 * the whole index), and `children` holds exactly `subtreeCount` further
 * entries, one per immediate subdirectory, in on-disk order.
 *
 * An INVALIDATED entry (`entryCount < 0`) carries no `id` — git wrote no
 * oid for it, and none should be synthesised.
 */
export interface CacheTreeEntry {
  readonly path: string;
  /**
   * The raw component bytes, present only when `path` does not re-encode to
   * them (a BOM-prefixed or non-UTF-8 name). Writers emit these verbatim.
   */
  readonly nameBytes?: Uint8Array;
  readonly entryCount: number;
  readonly subtreeCount: number;
  readonly id?: ObjectId;
  readonly children: ReadonlyArray<CacheTreeEntry>;
}

export interface GitIndex {
  readonly version: 2 | 3;
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly extensions: ReadonlyArray<IndexExtension>;
  /**
   * Trailing hash bytes (SHA-1: 20 bytes, SHA-256: 32 bytes) that close the
   * index file format. Read but historically discarded; surfaced here so
   * `CachingIndexResolver` can use it for the racy-stat fallback path
   * (compare trailing bytes when `(mtime, size, ino)` match an observed
   * stat but the underlying file may have been mutated in the racy-stat
   * window). Empty (`Uint8Array(0)`) when constructed
   * from the empty-index defaults in `readIndex` (no underlying file).
   */
  readonly trailerSha: Uint8Array;
  /**
   * The `.git/index` file's own mtime (sec + ns), as observed by `readIndex`.
   * Threaded into `compareWorkingTreeDelta`'s stat-cache short-circuit as the
   * racy-clean guard's reference point — an entry not provably older than
   * this mtime must be re-hashed rather than trusted. Undefined on the
   * empty-index early return (no underlying file to stat).
   */
  readonly indexMtime?: {
    readonly seconds: number;
    readonly nanoseconds: number;
  };
}

export interface StatData {
  readonly ctimeSeconds: number;
  readonly ctimeNanoseconds: number;
  readonly mtimeSeconds: number;
  readonly mtimeNanoseconds: number;
  readonly dev: number;
  readonly ino: number;
  readonly mode: FileMode;
  readonly uid: number;
  readonly gid: number;
  readonly fileSize: number;
}

export function isStatClean(entry: IndexEntry, stat: StatData): boolean {
  return (
    entry.ctimeSeconds === stat.ctimeSeconds &&
    entry.ctimeNanoseconds === stat.ctimeNanoseconds &&
    entry.mtimeSeconds === stat.mtimeSeconds &&
    entry.mtimeNanoseconds === stat.mtimeNanoseconds &&
    entry.dev === stat.dev &&
    entry.ino === stat.ino &&
    entry.mode === stat.mode &&
    entry.uid === stat.uid &&
    entry.gid === stat.gid &&
    entry.fileSize === stat.fileSize
  );
}

/** A tree path a writer flags out: where it lives, its blob and its mode. */
export type SkipWorktreeTarget = IndexPath & { readonly id: ObjectId; readonly mode: FileMode };

/**
 * Build a stage-0 index entry for a tree path that is absent from the working
 * tree: every stat field zeroed, the `skipWorktree` flag set. `status` skips
 * skip-worktree entries, so the zeroed stats are never consulted.
 *
 * Shared by the sparse-aware primitives (`materializeTree`,
 * `buildIndexFromTree`) so the synthesised-entry shape lives in one place.
 */
export const skipWorktreeEntry = (entry: SkipWorktreeTarget): StageZeroEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: entry.mode,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id: entry.id,
  flags: { ...STAGE0_FLAGS, skipWorktree: true },
  path: entry.path,
  ...(entry.pathBytes === undefined ? {} : { pathBytes: entry.pathBytes }),
});

/** The entry with the skip-worktree bit set; every other bit and the stat data stay, as git's apply_sparse_checkout keeps them. */
export const withSkipWorktree = <E extends IndexEntry>(entry: E): E =>
  entry.flags.skipWorktree ? entry : { ...entry, flags: { ...entry.flags, skipWorktree: true } };

/** git keeps the cache entry of a path the operation leaves unchanged and sets its bit; a changed path gets a fresh one. */
export const flaggedOutEntry = (
  held: IndexEntry | undefined,
  target: SkipWorktreeTarget,
): IndexEntry =>
  held !== undefined && held.id === target.id && held.mode === target.mode
    ? withSkipWorktree(held)
    : skipWorktreeEntry(target);

/**
 * The entry relocated to `to`. Built field by field so the previous raw path
 * bytes never ride along to a path they do not spell.
 */
export const withPath = (entry: IndexEntry, to: IndexPath): IndexEntry => ({
  ctimeSeconds: entry.ctimeSeconds,
  ctimeNanoseconds: entry.ctimeNanoseconds,
  mtimeSeconds: entry.mtimeSeconds,
  mtimeNanoseconds: entry.mtimeNanoseconds,
  dev: entry.dev,
  ino: entry.ino,
  mode: entry.mode,
  uid: entry.uid,
  gid: entry.gid,
  fileSize: entry.fileSize,
  id: entry.id,
  flags: entry.flags,
  path: to.path,
  ...(to.pathBytes === undefined ? {} : { pathBytes: to.pathBytes }),
});
