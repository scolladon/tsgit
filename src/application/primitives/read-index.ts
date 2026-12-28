import { errorDataCode } from '../../domain/error-data-code.js';
import { invalidIndexHeader } from '../../domain/git-index/error.js';
import { type GitIndex, parseIndex } from '../../domain/git-index/index.js';
import { bytesToHex } from '../../domain/objects/encoding.js';
import type { Context } from '../../ports/context.js';
import type { FileStat } from '../../ports/file-system.js';
import { clearSkipWorktreeFromPresentFiles } from './internal/clear-skip-worktree-from-present-files.js';
import { assertRepoSettingsValid } from './internal/repo-settings-gate.js';
import { indexPath } from './path-layout.js';
import {
  exceedsMaxIndexBytes,
  REASON_INDEX_CHECKSUM_MISMATCH,
  REASON_INDEX_EXCEEDS_MAX,
} from './validators.js';

const NS_PER_SECOND = 1_000_000_000n;

/**
 * Raw on-disk size above which a parsed `GitIndex` is never retained in the
 * session-lifetime cache — read, verified and parsed fresh on every call
 * instead. `parseIndex`'s output runs 3-5x the raw byte count (per-entry
 * objects, decoded paths, oid hex strings), so caching a file up to
 * `MAX_INDEX_BYTES` (256 MiB) could retain the better part of a gigabyte for
 * as long as the Context lives, for a file large enough that a repeat read
 * is not the common case this cache exists to serve. An over-threshold file
 * still reads and parses correctly — it is simply never cached — mirroring
 * the FlatTree cache's own "accept the drop, document it" posture for an
 * over-cap tree.
 */
const INDEX_CACHE_MAX_RAW_BYTES = 32 * 1024 * 1024;

export const indexMtimeFrom = (stat: FileStat): { seconds: number; nanoseconds: number } => ({
  seconds: Math.floor(stat.mtimeMs / 1000),
  nanoseconds: stat.mtimeNs === undefined ? 0 : Number(stat.mtimeNs % NS_PER_SECOND),
});

/**
 * The cache validity key: every field that would move if a writer (this
 * process or an external one) replaced `.git/index`. `mtimeNs` AND `ino` are
 * both required, not just `mtimeMs` — a second-resolution filesystem cannot
 * otherwise distinguish two writes landing in the same clock tick.
 */
interface IndexCacheKey {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtimeNs: bigint | undefined;
  readonly ino: number;
}

interface IndexCacheEntry {
  readonly key: IndexCacheKey;
  readonly index: Promise<GitIndex>;
}

// Keyed on `ctx.session` — not `ctx` itself — so a Context derived from the
// same repository-open shares this cache instead of missing on every
// spread-derivation, mirroring `config-read.ts`. Safe to share PURELY by
// session despite `.git/index` being per-worktree (`indexPath` reads
// `ctx.layout.gitDir`, which differs across worktrees): the entry's own
// `(size, mtimeMs, mtimeNs, ino)` key self-validates on every read, so a
// worktree switch (different file, different inode) is a correctly-detected
// cache MISS, never a wrong-file hit — at worst, interleaved worktree reads
// evict each other's entry, a perf cost, never a correctness one. Cache
// reference is mutable so test code can swap in a fresh WeakMap and
// guarantee isolation between cases that re-use the same session — mirrors
// `config-read.ts`'s own reset story.
const cache: WeakMap<Context['session'], IndexCacheEntry> = new WeakMap();

const keyFrom = (stat: FileStat): IndexCacheKey => ({
  size: stat.size,
  mtimeMs: stat.mtimeMs,
  mtimeNs: stat.mtimeNs,
  ino: stat.ino,
});

const sameKey = (a: IndexCacheKey, b: IndexCacheKey): boolean =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.mtimeNs === b.mtimeNs && a.ino === b.ino;

/**
 * A stat match is racy — and cannot be trusted on its own — when either
 * snapshot lacks nanosecond precision (undefined `mtimeNs`): two writes
 * inside the same millisecond then produce identical stat tuples. The
 * snapshot-resolver cache one layer up (`caching-index-resolver.ts`) faces
 * the identical problem and resolves it the same way, below.
 */
// Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent — the sole call site gates isRacyMatch behind `sameKey(cached.key, key)`, which already requires `a.mtimeNs === b.mtimeNs` literally; whenever this runs, the two operands are guaranteed equal, so the second operand (`b.mtimeNs === undefined`) is redundant with the first and its mutation can never change the result (full test/unit/application/primitives/read-index.test.ts passes unmutated for both the false-replacement and operator-flip forms).
const isRacyMatch = (a: IndexCacheKey, b: IndexCacheKey): boolean =>
  a.mtimeNs === undefined || b.mtimeNs === undefined;

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

/**
 * Trailer fallback for a racy stat match: the trailer bytes are the only
 * discriminant left against a same-tick external rewrite that happens to
 * reuse the exact stat tuple. One `readSlice` of the digest length —
 * negligible next to a full re-parse.
 */
const trailerStillMatches = async (
  ctx: Context,
  path: string,
  stat: FileStat,
  cachedIndex: Promise<GitIndex>,
): Promise<boolean> => {
  const cached = await cachedIndex;
  const trailerSize = cached.trailerSha.length;
  if (trailerSize === 0 || stat.size < trailerSize) return false;
  const trailer = await ctx.fs.readSlice(path, stat.size - trailerSize, trailerSize);
  return bytesEqual(trailer, cached.trailerSha);
};

/**
 * Read, verify and parse `.git/index` off disk — the full cost `readIndex`
 * pays on a cache miss. Unchanged from before caching existed: integrity
 * (trailer checksum) is verified BEFORE `parseIndex` runs, so a malformed
 * payload can never leak parser state through an error message.
 */
const loadIndex = async (ctx: Context, path: string, stat: FileStat): Promise<GitIndex> => {
  const bytes = await ctx.fs.read(path);
  // Post-check against the actual read size — defeats TOCTOU where a concurrent
  // writer grows the file between stat and read.
  if (exceedsMaxIndexBytes(bytes.length)) {
    throw invalidIndexHeader(REASON_INDEX_EXCEEDS_MAX);
  }

  // Integrity-first: validate trailing checksum BEFORE parsing the structure,
  // so malformed payloads cannot leak parser state through error messages.
  // Trailer size follows the active hash algorithm (SHA-1 = 20, SHA-256 = 32).
  const trailerSize = ctx.hashConfig.digestLength;
  // A file too short to carry the trailer is not a valid index. Reject early —
  // don't silently hand unvalidated bytes to parseIndex.
  if (bytes.length < trailerSize) {
    throw invalidIndexHeader('file is shorter than the hash trailer');
  }
  const payload = bytes.subarray(0, bytes.length - trailerSize);
  const trailerBytes = bytes.subarray(bytes.length - trailerSize);
  const trailer = bytesToHex(trailerBytes);
  const computed = await ctx.hash.hashHex(payload);
  if (computed !== trailer) {
    throw invalidIndexHeader(REASON_INDEX_CHECKSUM_MISMATCH);
  }

  return {
    ...parseIndex(bytes, ctx.hashConfig.digestLength),
    indexMtime: indexMtimeFrom(stat),
  };
};

/** The index file's stat, or `undefined` when no file is there; any other fault propagates. */
const statIndexIfPresent = async (ctx: Context, path: string): Promise<FileStat | undefined> => {
  try {
    return await ctx.fs.stat(path);
  } catch (err) {
    if (errorDataCode(err) === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
};

/**
 * The parsed `.git/index` exactly as stored, skip-worktree bits included: memoised per session and
 * keyed on the file's own stat, as described on {@link readIndex}.
 */
export async function readRawIndex(ctx: Context): Promise<GitIndex> {
  await assertRepoSettingsValid(ctx);
  const stat = await statIndexIfPresent(ctx, indexPath(ctx.layout.gitDir));
  if (stat === undefined) {
    return { version: 2, entries: [], extensions: [], trailerSha: new Uint8Array(0) };
  }
  return readIndexAt(ctx, stat);
}

/**
 * Read `.git/index`, memoised per session and keyed on the file's own
 * `(size, mtimeMs, mtimeNs, ino)` — following `config-read.ts`'s precedent. A
 * second call whose stat matches the cached key joins the cached parse
 * instead of re-reading, re-verifying and re-parsing the whole file. Above
 * {@link INDEX_CACHE_MAX_RAW_BYTES}, the cache is bypassed entirely — every
 * call re-reads, re-verifies and re-parses — so a very large index does not
 * pin a multi-hundred-megabyte parsed structure for the Context's lifetime.
 *
 * Three independent guards keep the cached path correct: the stat-key
 * comparison catches a change to the on-disk file (this process or an
 * external one); the trailer fallback catches a same-tick external rewrite
 * that a nanosecond-blind stat tuple cannot distinguish from no change at
 * all; and `invalidateIndexCache` — called from the index-lock commit path —
 * drops the entry unconditionally the moment THIS process writes a new
 * index, so neither of the read-side checks needs to run at all for our own
 * commits.
 */
export async function readIndex(ctx: Context): Promise<GitIndex> {
  // The clear is recomputed per call over the cached raw parse, so a file appearing or vanishing
  // between two calls is seen with no index change: git's `ls-files -t` view.
  return clearSkipWorktreeFromPresentFiles(ctx, await readRawIndex(ctx));
}

/**
 * Share the parse with later calls, unless it fails: a fault can pass with no change to the stat
 * key, so the next call reads again. An entry set meanwhile is not the one that failed, and stays.
 */
const remember = async (ctx: Context, entry: IndexCacheEntry): Promise<GitIndex> => {
  cache.set(ctx.session, entry);
  try {
    return await entry.index;
  } catch (err) {
    if (cache.get(ctx.session) === entry) cache.delete(ctx.session);
    throw err;
  }
};

/**
 * {@link readIndex} for a caller already holding the index file's `stat` —
 * the index-lock commit, which stats the index under the lock anyway.
 */
export async function readIndexAt(ctx: Context, stat: FileStat): Promise<GitIndex> {
  const path = indexPath(ctx.layout.gitDir);
  // Pre-check against stat to reject oversized files before allocating.
  if (exceedsMaxIndexBytes(stat.size)) {
    throw invalidIndexHeader(REASON_INDEX_EXCEEDS_MAX);
  }
  if (stat.size > INDEX_CACHE_MAX_RAW_BYTES) {
    return loadIndex(ctx, path, stat);
  }
  const key = keyFrom(stat);
  const cached = cache.get(ctx.session);
  if (cached !== undefined && sameKey(cached.key, key)) {
    const trusted =
      !isRacyMatch(cached.key, key) || (await trailerStillMatches(ctx, path, stat, cached.index));
    if (trusted) return cached.index;
  }
  return remember(ctx, { key, index: loadIndex(ctx, path, stat) });
}

/**
 * Drop the cached `readIndex` entry for the session — called from the
 * index-lock commit path (`internal/index-lock.ts`) immediately after a
 * successful write, so the next `readIndex` on this session always sees the
 * commit regardless of stat granularity.
 */
export const invalidateIndexCache = (ctx: Context): void => {
  cache.delete(ctx.session);
};
