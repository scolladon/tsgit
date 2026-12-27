/**
 * Loose-first-then-packed ref lookup with mtime-based packed-refs cache invalidation.
 */
import {
  directoryNotEmpty,
  dirname,
  fileExists,
  fileNotFound,
  notADirectory,
  TsgitError,
} from '../../domain/error.js';
import { errorDataCode } from '../../domain/error-data-code.js';
import {
  concatBytes,
  decodeEscapingInvalid,
  encodeEscaped,
  hasEscapedBytes,
} from '../../domain/objects/encoding.js';
import { unexpectedObjectType } from '../../domain/objects/error.js';
import type { ObjectId, RefName } from '../../domain/objects/index.js';
import { invalidReflogEntry } from '../../domain/reflog/error.js';
import type { ReflogEntry } from '../../domain/reflog/reflog-entry.js';
import {
  parseReflogBytes,
  parseReflogLenientBytes,
  serializeReflogRewriteLineBytes,
} from '../../domain/reflog/reflog-format.js';
import {
  invalidRef,
  type ReftableCheck,
  refChainTooDeep,
  refCycleDetected,
  refLocked,
  refUpdateConflict,
} from '../../domain/refs/error.js';
import {
  isPerWorktreeRef,
  isSafeRefName,
  type PackedRefEntry,
  parseLooseRef,
  parsePackedRefs,
  serializeDirectRef,
  serializePackedRefs,
  serializeSymbolicRef,
} from '../../domain/refs/index.js';
import {
  isSkippedByLooseIterator,
  isSkippedByRefsVerify,
} from '../../domain/refs/loose-entry-name.js';
import { type LooseBody, readLooseBody } from '../../domain/refs/loose-ref.js';
import { packedRefsWithout } from '../../domain/refs/packed-refs.js';
import {
  bareStoreRefName,
  isPseudoRef,
  linkedWorktreeRefPrefix,
  PER_WORKTREE_PREFIXES,
} from '../../domain/refs/per-worktree-ref.js';
import {
  firstRefNameConflict,
  type RefNameFacts,
  refNamePrefixes,
  type TransactionNames,
} from '../../domain/refs/ref-name-conflict.js';
import { compareRefNames } from '../../domain/refs/ref-name-order.js';
import {
  isBranchReferent,
  isOutsideRefsNamespace,
  isRootRefName,
  isValidSymrefReferent,
} from '../../domain/refs/symref-referent.js';
import { type TakenNameIndex, takenNameIndex } from '../../domain/refs/taken-name-index.js';
import { isRefsLinkText } from '../../domain/repository/head-ref.js';
import type { Context } from '../../ports/context.js';
import type { DirEntry, FileStat, FileSystem } from '../../ports/file-system.js';
import { atomicWriteFile, atomicWriteRef, withLockFile } from './atomic-write.js';
import type { RealpathOutcome } from './internal/alternate-chain.js';
import { boundedMapFor } from './internal/concurrency.js';
import { removeEmptyDirectory, removeEmptyDirectoryTree } from './internal/empty-directories.js';
import {
  isAbsent,
  isPathTooLong,
  lstatIfPresent,
  lstatIfReachable,
  readEscapedUtf8,
} from './internal/fs-probes.js';
import { invalidateHeadSlot, readHeadFile } from './internal/head-file.js';
import { linkedWorktreeAdmins } from './internal/linked-worktrees.js';
import { assertLoosePaths, hasPath } from './internal/loose-ref-name.js';
import { realPathOutcomeOf } from './internal/real-path.js';
import {
  asOrdinary,
  isCheckedWhenAbsent,
  isRefChanging,
  NO_TRANSACTION_NAMES,
  prefixRelatedTransactionNames,
  refNameConflictRefusal,
} from './internal/transaction-names.js';
import {
  commonGitDir,
  lockSuffix,
  logsDir,
  looseObjectPath,
  packedRefsPath,
  type RefLocation,
  refLocation,
  refReflogPath,
} from './path-layout.js';
import { readObject, readObjectMetadata } from './read-object.js';
import {
  commitRefUpdate,
  prepareRefUpdate,
  type ReflogWrite,
  recordRefUpdate,
} from './record-ref-update.js';
import { createReftableRefStore } from './reftable-ref-store.js';
import { MAX_REFLOG_BYTES } from './types.js';

export interface RefStore {
  /**
   * Resolve a ref name to its direct ObjectId target, without following symbolic refs.
   * Returns undefined if the ref doesn't exist in either loose or packed storage.
   * Throws if the loose file content is a symbolic ref (callers must handle).
   * Every reader on a write route (compare-and-swap, presence, the write chain)
   * reads through it, so it sees the loose file the write will touch.
   */
  resolveDirect(name: RefName): Promise<ResolveDirectResult>;
  /**
   * {@link resolveDirect} for a name this backend listed. git's ref iterators hand out the
   * value they listed, where a read of the same name ends at a loose path the file system
   * refuses as too long: only a caller that walks every ref still gets the packed value.
   */
  resolveListed(name: RefName): Promise<ResolveDirectResult>;
  /**
   * Apply every update in `updates`, in order, as one call. Each `set` /
   * `setSymbolic` writes atomically through the ref lock; each `delete`
   * removes the ref and tombstones its reflog; each carried `reflog` (or a
   * bare `reflogOnly` entry) appends through the same gate `recordRefUpdate`
   * applies. The single call is what lets a coupled write (e.g. a branch tip
   * plus the symbolic HEAD's reflog entry) land together instead of as two
   * separately-observable mutations. A run of consecutive deletes is one
   * transaction: every compare-and-swap is checked before anything changes,
   * and the files backend locks and rewrites `packed-refs` once for the run.
   */
  applyRefUpdates(updates: readonly RefUpdate[]): Promise<void>;
  /**
   * Every ref this backend knows, merged across the per-worktree and common
   * scopes, deduplicated, sorted by name. An optional `prefix` restricts the
   * result to names starting with it (e.g. `refs/heads/`). A loose directory
   * that cannot be read is skipped, its refs absent, as git's iterator does. A
   * loose ref whose content fails to parse is silently excluded — {@link verifyIntegrity}
   * reports it instead.
   */
  listRefs(prefix?: RefName): Promise<readonly RefEntry[]>;
  /**
   * Every ref NAME this backend knows, merged across scopes, deduplicated,
   * sorted — {@link listRefs} without resolving a single one, for a caller
   * that only ever reads `.name` off the result. Deliberately unfiltered,
   * unlike `listRefs` (and, like it, skipping a loose directory that cannot be
   * read): a loose ref whose content fails to parse still
   * contributes its name here, because the files backend never opens the
   * file to find out.
   *
   * That is an enumeration contract, NOT a claim to match any one git
   * command — git itself is not consistent here, measured at 2.55.0 on a
   * repository carrying one unparseable loose ref: `for-each-ref` and
   * `branch` warn `ignoring broken ref` and omit it (exit 0), while
   * `rev-list --branches` and `bundle create --all` refuse outright with
   * `fatal: bad object`. Skip-or-refuse is therefore the CALLER's policy to
   * pick, and each one already does: `fsck` and `reflog expire` tolerate,
   * `rev-list --all` and `bundle create` propagate. Filtering here would impose
   * for-each-ref's answer on every caller — including the ones git makes
   * fatal — and would cost one file read per loose name to discover
   * something no caller had asked about.
   */
  listRefNames(prefix?: RefName): Promise<readonly RefName[]>;
  /**
   * Backend-owned ref-content health. The files backend reports loose refs
   * whose body is neither a well-formed OID nor a `ref: <target>` line
   * (`badRefContent`), and well-formed loose OIDs with no LOOSE object
   * backing them (`badRefOid`) — a cheap local-store probe, not a
   * pack-aware reachability audit. The reftable backend has no raw per-ref
   * text to run that grammar check against, so `badRefContent` never
   * appears there; it instead reports one `badReftableTable` finding per
   * table that fails a structural check, naming the table and the check.
   * The files backend also reports every loose ref that is a symbolic link
   * (`symlinkRef`), whatever its text names and whether or not it resolves —
   * git's deprecation notice, which never fails the audit. The walk never
   * reads through a link, and checks `HEAD` after `refs/**`, as git does.
   * Independent of any external reachability scope.
   */
  verifyIntegrity(): Promise<readonly RefIntegrityFinding[]>;
  /** `name`'s reflog, oldest-first. Empty when the ref has no reflog. */
  readReflog(name: RefName): Promise<readonly ReflogEntry[]>;
  /**
   * Same contract as {@link readReflog}, except a line that does not parse is
   * skipped instead of failing the whole file — an object reachable only
   * from that ONE entry stays rooted rather than silently falling out of a
   * retention scan over one malformed neighbour. The `MAX_REFLOG_BYTES` cap
   * still throws: an over-cap reflog that silently rooted nothing would be
   * the exact silent-data-loss shape leniency must not create. Every I/O
   * fault still propagates.
   */
  readReflogLenient(name: RefName): Promise<readonly ReflogEntry[]>;
  /**
   * Moves `from`'s reflog onto `to`, leaving `from` with none. When `from`
   * has no reflog this is a pure no-op on both backends: whether `to`'s
   * existing log survives is the caller's decision (a forced rename drops it
   * first). Otherwise, per backend:
   * - files: `from`'s file is renamed onto `to`'s — `to`'s log becomes
   *   exactly `from`'s, byte for byte (a malformed line survives verbatim),
   *   replacing whatever `to` had.
   * - reftable: `from`'s live records are re-keyed onto `to`, each at its
   *   own update index, MERGED into `to`'s live history rather than
   *   replacing it; `from`'s records are tombstoned.
   */
  moveReflog(from: RefName, to: RefName): Promise<void>;
  /**
   * Copies `from`'s reflog onto `to`, leaving `from`'s own log untouched —
   * unlike {@link moveReflog}, both names carry the history afterward;
   * `from` having no reflog is a pure no-op. Only a reftable rename of a
   * symbolic tracking ref copies a log today; the files arm stays so that
   * `RefStore` remains one backend-neutral port — narrowing the method to
   * the reftable store would force its one caller to cast by backend.
   */
  copyReflog(from: RefName, to: RefName): Promise<void>;
  /**
   * Whether `name` has a reflog at all — a file-presence question
   * independent of entry count (an emptied-but-present log still counts,
   * matching real git), and independent of `listReflogs`'s whole-tree walk:
   * the files backend answers with one `exists` probe on `name`'s own
   * reflog path, never a `logs/**` enumeration of every OTHER ref's.
   */
  hasReflog(name: RefName): Promise<boolean>;
  /** Every ref this backend has a reflog for, merged across scopes. */
  listReflogs(): Promise<readonly RefName[]>;
  /**
   * Pack every ref into the backend's most-compact on-disk form, and
   * remove whatever the packing makes redundant. Mirrors git's
   * `pack-refs --all` — every ref is always in scope; there is no
   * bare/tags-only mode, because the reftable backend's whole-stack
   * compaction has no per-namespace equivalent to express one.
   *
   * Files: rewrites `packed-refs` from every current packable ref (loose ∪
   * already-packed) and deletes the loose files that now duplicate it.
   * Reftable: compacts the whole stack into one table (tombstones elided)
   * and unlinks orphaned `*.ref` / `*.temp` files the resulting
   * `tables.list` no longer names.
   */
  packRefs(): Promise<PackRefsOutcome>;
  /** Refuses the names this backend cannot store: on the files backend, those that have no path. */
  readonly assertStorable: (names: ReadonlyArray<RefName>) => void;
}

/** Backend-neutral counts {@link RefStore.packRefs} reports. Never a table
 *  count or any other internal compaction detail — auto-compaction's own
 *  metric can legitimately differ, byte for byte, between two equally
 *  correct implementations. */
export interface PackRefsOutcome {
  readonly packedRefCount: number;
  readonly prunedLooseRefCount: number;
  readonly removedOrphanCount: number;
}

export type ResolveDirectResult =
  | { readonly kind: 'direct'; readonly id: ObjectId }
  | { readonly kind: 'symbolic'; readonly target: RefName }
  | { readonly kind: 'missing' };

export interface RefEntry {
  readonly name: RefName;
  readonly value: ResolveDirectResult;
}

/** Why git's realpath of a symlinked ref died: the fault its `Invalid path` line names. */
export type RefsVerifyEndReason =
  'FILE_NOT_FOUND' | 'NOT_A_DIRECTORY' | 'PERMISSION_DENIED' | 'SYMLINK_LOOP';

/** Why git's walk could not open or stat a path and warned instead of judging it: the
 *  permissions refused, or a component turned into a regular file under the walk. */
export type UnreadablePathReason = 'PERMISSION_DENIED' | 'NOT_A_DIRECTORY';

export type RefIntegrityFinding =
  | { readonly ref: RefName; readonly msgId: 'badRefContent' }
  | { readonly ref: RefName; readonly msgId: 'symlinkRef' }
  | { readonly ref: RefName; readonly msgId: 'badRefName' }
  | { readonly ref: RefName; readonly msgId: 'badRefFiletype' }
  | {
      readonly ref: RefName;
      readonly msgId: 'cannotReadRef';
      readonly path: string;
      readonly reason: 'PERMISSION_DENIED';
    }
  | { readonly ref: RefName; readonly msgId: 'badRefOid'; readonly target: ObjectId }
  | {
      readonly ref: RefName;
      readonly msgId: 'badReferentName' | 'symrefTargetIsNotARef' | 'badHeadTarget';
      readonly referent: string;
    }
  | { readonly ref: RefName; readonly msgId: 'refMissingNewline' }
  | {
      readonly ref: RefName;
      readonly msgId: 'refsVerifyEnded';
      readonly path: string;
      readonly reason: RefsVerifyEndReason;
    }
  | { readonly ref: RefName; readonly msgId: 'trailingRefContent'; readonly trailing?: string }
  | {
      readonly msgId: 'unreadableRefPath';
      readonly operation: 'open-directory' | 'stat';
      readonly path: string;
      readonly reason: UnreadablePathReason;
    }
  | {
      readonly msgId: 'refsWalkFailed';
      readonly path: string;
      readonly reason: UnreadablePathReason;
    }
  | { readonly msgId: 'rootRefsUnreadable'; readonly path: string }
  | {
      readonly table: string;
      readonly msgId: 'badReftableTable';
      readonly check: ReftableCheck;
    };

/**
 * A reflog entry to append, carrying what `recordRefUpdate` needs.
 * `unconditional` skips the usual "does this ref already log" gate — the
 * flag `refs/stash` needs, because git always logs the stash even though it
 * sits outside the default-loggable prefix set.
 */
export interface ReflogAppend {
  readonly oldId: ObjectId;
  readonly newId: ObjectId;
  readonly message: string;
  readonly unconditional?: boolean;
}

/**
 * One ref mutation to apply through {@link RefStore.applyRefUpdates}. `expected`
 * is the CAS guard (an `ObjectId` the ref must currently hold, or `'absent'`
 * for "must not exist"); a mismatch throws `REF_UPDATE_CONFLICT`. `reflog`
 * appends through the same `recordRefUpdate` gate a direct call would —
 * `reflogOnly` is the shape for a log entry with no accompanying ref write
 * (e.g. the coupled-HEAD entry a branch update also produces). `reflogReplace`
 * is the files backend's only way to express dropping/filtering existing
 * entries (`reflog delete`/`expire`, stash drop); the reftable backend must
 * decompose it into one log tombstone per REMOVED entry, each carrying that
 * entry's own `update_index`, not the new one. `import` is for the refs a new
 * repository receives: the files backend keeps a name with no loose path in
 * `packed-refs`, without a log.
 */
export type RefUpdate =
  | {
      readonly kind: 'set';
      readonly name: RefName;
      readonly id: ObjectId;
      readonly expected?: ObjectId | 'absent';
      readonly reflog?: ReflogAppend;
    }
  | {
      readonly kind: 'setSymbolic';
      readonly name: RefName;
      readonly target: RefName;
      readonly expected?: ObjectId | 'absent';
      readonly reflog?: ReflogAppend;
    }
  | {
      readonly kind: 'delete';
      readonly name: RefName;
      readonly expected?: ObjectId | 'absent';
    }
  | {
      readonly kind: 'import';
      readonly name: RefName;
      readonly id: ObjectId;
      readonly reflog?: ReflogAppend;
    }
  | {
      readonly kind: 'reflogOnly';
      readonly name: RefName;
      readonly reflog: ReflogAppend;
    }
  | {
      readonly kind: 'reflogReplace';
      readonly name: RefName;
      readonly entries: readonly ReflogEntry[];
    };

/** Every update but an import, which only a new repository receives. */
export type OrdinaryUpdate = Exclude<RefUpdate, { kind: 'import' }>;

type ImportUpdate = Extract<RefUpdate, { kind: 'import' }>;

/** An import that `packed-refs` holds on every host: some have no loose path for the name. */
const isPackedImport = (update: RefUpdate): update is ImportUpdate =>
  update.kind === 'import' && hasEscapedBytes(update.name);

/**
 * Store cache, keyed on `Context` object identity — deliberately NOT on
 * `ctx.session`, unlike every other cache this plan re-keys.
 *
 * A `RefStore` closes over `ctx` at construction and reads far more of it
 * than just `layout.gitDir` during its lifetime: `packRefs()` peels tags via
 * `readObject(ctx, …)` (itself sensitive to `ctx.fs`, `ctx.hashConfig`,
 * `ctx.promisor`, `ctx.deltaCache`) and pools that work through
 * `boundedMapFor(ctx, 'ioBound', …)` (sensitive to `ctx.concurrency`).
 * Sharing the whole object across two Context values that agree on session
 * (and even gitDir) but differ in `fs` or `concurrency` — exactly the shape
 * a test takes when it swaps in a failing/proxied `fs` or an explicit
 * concurrency override via `{ ...ctx, fs: proxy }` / `{ ...ctx, concurrency }`
 * — silently resolves every read/write against the WRONG fs or ignores the
 * override, because the cached store keeps using whichever Context built it
 * first. Measured: both shapes broke real tests before this cache was
 * pinned back to literal identity. A compound key naming every field the
 * closure touches would have to name nearly the whole Context to stay safe,
 * which is indistinguishable from identity — so identity is what this cache
 * uses.
 *
 * This is not a regression for the cross-worktree win a session token
 * unlocks: `listWorktrees` (`list-worktrees.ts`) delivers it by reusing the
 * SAME `mainCtx` object for every worktree's shared-ref lookup, which hits
 * this very identity-keyed cache on every call after the first — no
 * session-keying required.
 */
const storeCache = new WeakMap<Context, RefStore>();

export function getRefStore(ctx: Context): RefStore {
  let store = storeCache.get(ctx);
  if (store === undefined) {
    store = createRefStore(ctx);
    storeCache.set(ctx, store);
  }
  return store;
}

/** Whether `name` exists in either loose or packed storage — the one seam every existence-probe caller shares. */
export async function refExists(ctx: Context, name: RefName): Promise<boolean> {
  return (await getRefStore(ctx).resolveDirect(name)).kind !== 'missing';
}

const HEAD_NAME: RefName = 'HEAD' as RefName;

/** `err`'s code, or a sentinel no code set below holds — the one spelling the
 *  membership tests share, so a code-less failure misses every one of them. */
// Stryker disable next-line StringLiteral: equivalent — no code set in this module contains the empty string, so any other sentinel is a non-member in exactly the same way.
const errorCodeOf = (err: unknown): string => errorDataCode(err) ?? '';

const PERMISSION_DENIED_CODE = 'PERMISSION_DENIED';
const NOT_A_DIRECTORY_CODE = 'NOT_A_DIRECTORY';

/** What a worktree's own refs namespace answers when git cannot search it. */
const UNSEARCHABLE_OWN_CODES: ReadonlySet<string> = new Set([
  PERMISSION_DENIED_CODE,
  NOT_A_DIRECTORY_CODE,
]);

/** What reading one loose ref file for the integrity walk met. */
type LooseReadOutcome =
  | { readonly kind: 'absent' }
  | { readonly kind: 'read'; readonly raw: string }
  | { readonly kind: 'refused'; readonly finding: RefIntegrityFinding };

const ABSENT_READ: LooseReadOutcome = { kind: 'absent' };

const statRefusalOf = (path: string, reason: UnreadablePathReason): LooseReadOutcome => ({
  kind: 'refused',
  finding: { msgId: 'unreadableRefPath', operation: 'stat', path, reason },
});

/** How a rename onto a directory is refused: `PERMISSION_DENIED` on every
 *  adapter, `DIRECTORY_NOT_EMPTY` on Linux when the directory holds the lock
 *  being renamed, as the `<id>/.lock` of a bare `worktrees/<id>` does. */
const RENAME_OVER_DIRECTORY_CODES: ReadonlySet<string> = new Set([
  'PERMISSION_DENIED',
  'DIRECTORY_NOT_EMPTY',
]);

/** The stat failures that mean "no directory here": the path, or a
 *  component above it, is absent or a regular file. */
const NOT_A_DIRECTORY_PATH_CODES: ReadonlySet<string> = new Set([
  'FILE_NOT_FOUND',
  'NOT_A_DIRECTORY',
]);

/** Every refusal a `<loose>.lock` creation can carry when a regular file, not
 *  contention, is what blocked it: the adapters that surface the path fault,
 *  and `REF_LOCKED` for the one whose lock creation cannot report a reason. */
const LOCK_PATH_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ...NOT_A_DIRECTORY_PATH_CODES,
  'REF_LOCKED',
]);

/** Whether `dir` sits strictly below an immediate child of `root` — the
 *  only directories an empty-parent climb may remove. */
const isPrunableParent = (dir: string, root: string): boolean =>
  dir.startsWith(`${root}/`) && dirname(dir) !== root;

type PathKind = 'directory' | 'file' | 'absent';

/** {@link PathKind} with a symbolic link told apart from a regular file. */
type LooseLeafKind = PathKind | 'link';

/** A loose ref's leaf, read without following it: a regular file's content,
 *  a symbolic link, no loose ref (absent, or a directory — the packed store
 *  still answers), or a regular file in the path, which git's reader reports
 *  as no ref at all WITHOUT consulting `packed-refs`. */
type LooseLeaf =
  | { readonly kind: 'content'; readonly content: string }
  | { readonly kind: 'symlink' }
  | { readonly kind: 'none' }
  | { readonly kind: 'blocked' };

/** What an `lstat` found at a loose path — `absent` when it found nothing. */
const leafKindOf = (stat: FileStat | undefined): LooseLeafKind => {
  if (stat === undefined) return 'absent';
  if (stat.isDirectory) return 'directory';
  return stat.isSymbolicLink ? 'link' : 'file';
};

const NO_LEAF: LooseLeaf = { kind: 'none' };
const BLOCKED_LEAF: LooseLeaf = { kind: 'blocked' };
const SYMLINK_LEAF: LooseLeaf = { kind: 'symlink' };
const MISSING: ResolveDirectResult = { kind: 'missing' };

/** A no-follow probe of one path: its `lstat`, or `undefined` on the misses it folds. */
type LeafProbe = (fs: FileSystem, path: string) => Promise<FileStat | undefined>;

/** How the loose walk treats one directory entry: descend it, list it, or
 *  drop it. */
type ListedKind = 'directory' | 'ref' | 'unlisted';

/** The `stat` failures that drop a symbolic link from the loose walk, as a
 *  failed `stat` drops it from git's: dangling, through a regular file, a
 *  loop, or a resolution longer than the file system allows. */
const UNRESOLVABLE_LINK_CODES: ReadonlySet<string> = new Set([
  'FILE_NOT_FOUND',
  'NOT_A_DIRECTORY',
  'PERMISSION_DENIED',
  'PATH_TOO_LONG',
]);
/** The no-follow open refusals the plain loose reader decides instead: an
 *  adapter without the open, a regular file in the path, or an unreadable
 *  regular file. */
const PLAIN_READER_CODES: ReadonlySet<string> = new Set([
  'UNSUPPORTED_OPERATION',
  'NOT_A_DIRECTORY',
  'PERMISSION_DENIED',
]);

/** The byte-smaller of two optional names. */
const smallerName = (a: RefName | undefined, b: RefName | undefined): RefName | undefined =>
  a === undefined || (b !== undefined && compareRefNames(b, a) < 0) ? b : a;

/** One packable ref's surviving loose file, and what kind of leaf it is. */
interface LooseDuplicate {
  readonly name: RefName;
  readonly loose: string;
  /** The value `packed-refs` now carries for `name`. */
  readonly id: ObjectId;
  readonly kind: 'file' | 'link';
}

/** git's pruning order — descending full ref name, across every namespace. */
const byDescendingName = (a: LooseDuplicate, b: LooseDuplicate): number =>
  compareRefNames(b.name, a.name);

/** One delete's loose-file footprint, resolved before any lock is taken. */
interface DeleteTarget {
  readonly name: RefName;
  readonly dir: string;
  readonly loose: string;
  readonly reflog: string;
  /** Whether the loose file's parent was a directory before its lock. */
  readonly looseDirExists: boolean;
}

type DeleteUpdate = Extract<OrdinaryUpdate, { kind: 'delete' }>;

/** One absent name a transaction would create or delete, with what storage
 *  holds around it and whether git checks it while taking its lock. */
interface NameCheck {
  readonly name: RefName;
  readonly facts: RefNameFacts;
  readonly checkedUnderLock: boolean;
  /** Whether a directory sits at the name's loose path — the `EISDIR` git's
   *  own lock meets, and clears or refuses, at this update's turn. */
  readonly looseDirectory: boolean;
}

/** `applyRefUpdates`' unit of work: a run of consecutive deletes applied as
 *  one transaction, or any other single update. */
type UpdateRun =
  | { readonly kind: 'deletes'; readonly updates: readonly DeleteUpdate[] }
  | { readonly kind: 'one'; readonly update: Exclude<OrdinaryUpdate, DeleteUpdate> };

/** Splits `updates` into {@link UpdateRun}s, preserving their order. */
function toUpdateRuns(updates: readonly OrdinaryUpdate[]): readonly UpdateRun[] {
  const runs: UpdateRun[] = [];
  let deletes: DeleteUpdate[] = [];
  for (const update of updates) {
    if (update.kind === 'delete') {
      deletes.push(update);
      continue;
    }
    if (deletes.length > 0) runs.push({ kind: 'deletes', updates: deletes });
    deletes = [];
    runs.push({ kind: 'one', update });
  }
  if (deletes.length > 0) runs.push({ kind: 'deletes', updates: deletes });
  return runs;
}

/**
 * git's `ref_update_reject_duplicates`: a transaction naming a ref twice
 * refuses `multiple updates for ref '<name>' not allowed` — before any lock
 * or compare-and-swap, reporting the smallest duplicated name once the names
 * are sorted. `REF_CYCLE_DETECTED` is the refusal git's same "multiple
 * updates" check already maps to for a chain that meets a name twice; here
 * the name is met twice directly.
 */
function assertNoDuplicateNames(updates: readonly DeleteUpdate[]): void {
  const duplicate = smallestDuplicateName(updates);
  if (duplicate !== undefined) throw refCycleDetected([duplicate, duplicate]);
}

/** git's `ref_update_reject_duplicates` runs at the head of the prepare, ahead
 *  of every lock and compare-and-swap — so each delete run is screened for a
 *  repeated name before any update contributes a refusal of its own. */
function assertNoRunRepeatsAName(updates: readonly OrdinaryUpdate[]): void {
  for (const run of toUpdateRuns(updates)) {
    if (run.kind === 'deletes') assertNoDuplicateNames(run.updates);
  }
}

/** The byte-wise smallest name `updates` carries more than once. */
function smallestDuplicateName(updates: readonly DeleteUpdate[]): RefName | undefined {
  const seen = new Set<RefName>();
  let smallest: RefName | undefined;
  for (const { name } of updates) {
    if (seen.has(name) && (smallest === undefined || compareRefNames(name, smallest) < 0))
      smallest = name;
    seen.add(name);
  }
  return smallest;
}

/** The directory an empty-parent climb starts from in the refs tree, keyed
 *  with the root it must stay below. */
const refsTreeParent = (target: DeleteTarget): readonly [string, string] => [
  dirname(target.loose),
  `${target.dir}/${REFS_DIR}`,
];

/** {@link refsTreeParent} for the target's reflog in the logs tree. */
const logsTreeParent = (target: DeleteTarget): readonly [string, string] => [
  dirname(target.reflog),
  `${logsDir(target.dir)}/${REFS_DIR}`,
];

const holdsAnyName = (index: PackedNameIndex, names: ReadonlySet<RefName>): boolean =>
  [...names].some((name) => index.has(name));

/** The nearest directory above `loose` whose path holds no escape. */
const deepestPath = (loose: string): string => {
  const parts = loose.split('/');
  return parts.slice(0, parts.findIndex(hasEscapedBytes)).join('/');
};

const packedCacheKey = (stat: FileStat): string => `${stat.mtimeMs}:${stat.size}`;
/** The smallest run whose updates can be left half-applied, and so the
 *  smallest one that pays for a prepare pass ahead of its writes. */
const MIN_TRANSACTION_SIZE = 2;
const REFS_DIR = 'refs';

function isFileNotFound(err: unknown): boolean {
  return errorDataCode(err) === 'FILE_NOT_FOUND';
}

/** The `parseLooseRef` mapping shared by every loose-content reader: `HEAD`'s file arm,
 *  `HEAD`'s read-through arm, and every other ref's loose file. */
const fromLooseContent = (content: string, hexLength: 40 | 64): ResolveDirectResult => {
  const parsed = parseLooseRef(content, hexLength);
  return parsed.type === 'symbolic'
    ? { kind: 'symbolic', target: parsed.target }
    : { kind: 'direct', id: parsed.target };
};

/**
 * The refusal for content read THROUGH a symbolic link, which can point
 * outside the repository: git reports such a ref broken and never prints the
 * file it followed, so the error names only the ref — no byte of the file.
 */
const unparseableFollowedContent = (name: RefName): TsgitError =>
  invalidRef(`${name} is a symbolic link to content that is not a ref`);

/**
 * The refusal for a loose ref file that does not parse. The file is reached by
 * a lexically composed path, so a symlinked DIRECTORY component can put any
 * file on the far end of a name the read guard accepts — the no-follow open
 * guards only the leaf. git reports such a ref broken by name alone, so the
 * refusal carries no byte of whatever was read.
 */
const unparseableLooseContent = (name: RefName): TsgitError => invalidRef(`${name} is broken`);

/** {@link fromLooseContent} with `refusal(name)` in place of the parse error,
 *  which carries the bytes it read: no loose reader may echo them. */
const fromNamedContent = (
  name: RefName,
  content: string,
  hexLength: 40 | 64,
  refusal: (name: RefName) => TsgitError,
): ResolveDirectResult => {
  try {
    return fromLooseContent(content, hexLength);
  } catch {
    throw refusal(name);
  }
};

const fromFollowedContent = (
  name: RefName,
  content: string,
  hexLength: 40 | 64,
): ResolveDirectResult => fromNamedContent(name, content, hexLength, unparseableFollowedContent);

const byName = (a: RefEntry, b: RefEntry): number => compareRefNames(a.name, b.name);

const byPackedRefName = (a: PackedRefEntry, b: PackedRefEntry): number =>
  compareRefNames(a.name, b.name);

/** One `verifyIntegrity` pass: what it found, whether git's walk died, the memoised gitdir spelling. */
interface IntegrityRun {
  readonly findings: RefIntegrityFinding[];
  ended: boolean;
  strippedGitDir?: Promise<string>;
}

/** What the `lstat` of a store's `refs` root says: walkable, missing, or a file or link git refuses. */
type RootKind = 'directory' | 'absent' | 'not-a-directory';

/** One ref store git's refs verify checks. `gitDir` is the common dir for the main store, the admin
 *  dir otherwise; `prefix` is "" or "worktrees/<id>/". */
interface IntegrityStore {
  readonly gitDir: string;
  readonly prefix: string;
}

const BACKSLASH = /\\/g;

/** The spelling a path is compared in: the realpath walk speaks `/`, a Windows gitdir may speak `\`
 *  and, like the filesystem it names, ignores case. */
const comparable = (path: string, windows: boolean): string =>
  windows ? path.replace(BACKSLASH, '/').toLowerCase() : path;

/** The realpath relative to the gitdir; absolute when it lies outside. */
const referentOf = (real: string, strippedGitDir: string, windows: boolean): string => {
  const cut = strippedGitDir.length + 1;
  const head = comparable(real.slice(0, cut), windows);
  return head === `${comparable(strippedGitDir, windows)}/` ? real.slice(cut) : real;
};

/** A rootless link target (Windows path syntax only) is git's missing-component death. */
const endOf = (
  failed: Extract<RealpathOutcome, { readonly kind: 'failed' }>,
): { readonly path: string; readonly reason: RefsVerifyEndReason } => ({
  path: failed.path,
  reason: failed.reason === 'ROOTLESS' ? 'FILE_NOT_FOUND' : failed.reason,
});

/** Backend dispatcher: `ctx.layout.refStorage` picks the files or reftable
 *  implementation. `getRefStore`'s `Context`-keyed memo (below) is what
 *  keeps this a one-shot decision per Context. */
export function createRefStore(ctx: Context): RefStore {
  if (ctx.layout.refStorage !== 'reftable') return createFilesRefStore(ctx);
  return withPseudoRefFiles(createReftableRefStore(ctx), createFilesRefStore(ctx));
}

/** git's `refs_read_raw_ref`: a pseudoref (`MERGE_HEAD`, `FETCH_HEAD`) is read
 *  from its file in the git dir, whatever backend holds every other ref. */
const withPseudoRefFiles = (backend: RefStore, files: RefStore): RefStore => ({
  ...backend,
  resolveDirect: (name) => (isPseudoRef(name) ? files : backend).resolveDirect(name),
});

/** A packed snapshot's point lookup — git's `find_reference_location`. */
interface PackedNameIndex {
  readonly get: (name: RefName) => PackedRefEntry | undefined;
  readonly has: (name: RefName) => boolean;
}

/**
 * git bisects the snapshot in the order it is held rather than indexing it
 * by name: `create_snapshot` sorts a file that does not claim the `sorted`
 * trait and trusts one that does, and every lookup then bisects what that
 * leaves. A file whose header claims `sorted` over lines that are not is
 * therefore searched as though it were, and the names the bisection steps
 * over are simply not there — which is why this is a search over `entries`
 * and not a `Map` that would find every one of them.
 *
 * git bisects by byte offset and rewinds to the enclosing record; bisecting
 * by record index lands on the same record whenever the records are equally
 * wide, and on a snapshot that really is sorted the two agree for every
 * file, since both find the only record that can match.
 */
function packedNameIndex(entries: readonly PackedRefEntry[]): PackedNameIndex {
  const get = (name: RefName): PackedRefEntry | undefined => {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const entry = entries[mid] as PackedRefEntry;
      if (entry.name === name) return entry;
      if (compareRefNames(entry.name, name) < 0) low = mid + 1;
      else high = mid;
    }
    return undefined;
  };
  return { get, has: (name) => get(name) !== undefined };
}

/** `loadPackedRefs`'s own return shape: the snapshot's entries (for a full
 *  scan — `collectCandidateNames`/`listRefNames`'s enumeration walks
 *  `entries` directly and has no name to index by) alongside the point
 *  lookup over those SAME entries, so `resolveDirect` never falls back to a
 *  linear scan over every packed ref. Always internally consistent — never a
 *  stale index alongside fresh `entries` or vice versa, including the
 *  "packed-refs file is absent" fast path, which returns a freshly empty
 *  pair rather than whatever the mtime+size cache still holds from before
 *  the file was removed. */
interface LoadedPackedRefs {
  readonly entries: readonly PackedRefEntry[];
  readonly byName: () => PackedNameIndex;
  /** Each name that is an ancestor directory of a packed ref, keyed to the
   *  first packed ref under it — built lazily, once per snapshot. */
  readonly smallestUnder: () => ReadonlyMap<string, RefName>;
}

/** Every ancestor prefix of every packed name, keyed to the first name under it: the smallest,
 *  unless the file claims an order it lacks, which git takes at its word. */
function buildSmallestUnderIndex(entries: readonly PackedRefEntry[]): ReadonlyMap<string, RefName> {
  const index = new Map<string, RefName>();
  for (const { name } of entries) {
    for (const prefix of refNamePrefixes(name)) {
      if (!index.has(prefix)) index.set(prefix, name);
    }
  }
  return index;
}

function lazySmallestUnderIndex(
  entries: readonly PackedRefEntry[],
): () => ReadonlyMap<string, RefName> {
  let index: ReadonlyMap<string, RefName> | undefined;
  return () => {
    index ??= buildSmallestUnderIndex(entries);
    return index;
  };
}

/** A parsed snapshot's indexes over `entries`. */
const loadedPackedRefs = (entries: readonly PackedRefEntry[]): LoadedPackedRefs => {
  const index = packedNameIndex(entries);
  return { entries, byName: () => index, smallestUnder: lazySmallestUnderIndex(entries) };
};

const EMPTY_BY_NAME_INDEX: PackedNameIndex = packedNameIndex([]);
const EMPTY_SMALLEST_UNDER_INDEX: ReadonlyMap<string, RefName> = new Map();
const EMPTY_PACKED_REFS: LoadedPackedRefs = {
  entries: [],
  byName: () => EMPTY_BY_NAME_INDEX,
  smallestUnder: () => EMPTY_SMALLEST_UNDER_INDEX,
};

interface WalkTarget {
  readonly root: string;
  readonly relative: string;
  readonly ownNamespace: boolean;
  /** The directory git opens first for this target: the common `refs`, or a per-worktree
   *  namespace; the walk reads it and every directory down to `root` before listing `root`. */
  readonly entry: string;
}

function createFilesRefStore(ctx: Context): RefStore {
  let packedCache: { readonly loaded: LoadedPackedRefs; readonly mtimeKey: string } | undefined;

  /** `packed-refs`' followed `stat`, `undefined` when absent. The no-follow probe
   *  answers a regular file — and an absence — itself, with no refusal; only a
   *  symbolic link pays the following `stat`. */
  async function statPackedRefs(path: string, probe: LeafProbe): Promise<FileStat | undefined> {
    const leaf = await probe(ctx.fs, path);
    if (leaf === undefined || !leaf.isSymbolicLink) return leaf;
    try {
      return await ctx.fs.stat(path);
    } catch (err) {
      if (isFileNotFound(err)) return undefined;
      throw err;
    }
  }

  async function loadPackedRefs(probe: LeafProbe = lstatIfPresent): Promise<LoadedPackedRefs> {
    const path = packedRefsPath(commonGitDir(ctx));
    const stat = await statPackedRefs(path, probe);
    if (stat === undefined) return EMPTY_PACKED_REFS;
    const key = packedCacheKey(stat);
    if (packedCache !== undefined && packedCache.mtimeKey === key) {
      return packedCache.loaded;
    }
    const content = await readEscapedUtf8(ctx.fs, path);
    const parsed = parsePackedRefs(content);
    // git's `create_snapshot`: a file that does not claim the `sorted` trait
    // is sorted here, once, before anything looks a name up in it; one that
    // claims it is taken at its word, lines and all.
    const entries = parsed.sorted ? parsed.entries : [...parsed.entries].sort(byPackedRefName);
    const loaded = loadedPackedRefs(entries);
    packedCache = { loaded, mtimeKey: key };
    return loaded;
  }

  async function readLooseContentAt(path: string): Promise<string | undefined> {
    try {
      return await readEscapedUtf8(ctx.fs, path);
    } catch (err) {
      if (await readsAsNoLooseRef(path, err)) return undefined;
      throw err;
    }
  }

  /** Absent, and a regular file in the path, both read as no loose ref — git's `ENOENT`
   *  and `ENOTDIR` alike; so does a directory at the path (`EISDIR`), which costs the one
   *  `stat` here. */
  async function readsAsNoLooseRef(path: string, err: unknown): Promise<boolean> {
    if (NOT_A_DIRECTORY_PATH_CODES.has(errorCodeOf(err))) return true;
    return (await pathKind(path)) === 'directory';
  }

  /**
   * `HEAD` through the single reader: a symlink whose link text is a
   * `refs/`-prefixed valid refname is reported symbolic — matching git —
   * WITHOUT ever dereferencing it; any other link text is read through
   * (`resolveSymlinkedRef`); a regular file parses exactly as any other
   * loose ref does; `unusable` folds to `missing` only for the
   * `FILE_NOT_FOUND` cause, so a permission or I/O fault on `HEAD` surfaces
   * to the caller instead of masquerading as an absent ref. `HEAD` is never
   * packed, so this never falls through to `loadPackedRefs`.
   */
  async function resolveHeadDirect(): Promise<ResolveDirectResult> {
    const head = await readHeadFile(ctx);
    if (head.kind === 'symlink') {
      return resolveSymlinkedRef(HEAD_NAME, `${ctx.layout.gitDir}/HEAD`, head.linkText);
    }
    if (head.kind === 'file') return fromLooseContent(head.content, ctx.hashConfig.hexLength);
    if (isFileNotFound(head.cause)) return MISSING;
    throw head.cause;
  }

  /** git's `read_ref_internal` symlink rule, for every loose ref: a `refs/`-prefixed VALID
   *  refname is a symref; any other link text falls through to an ordinary read of the file
   *  it names. */
  async function resolveSymlinkedRef(
    name: RefName,
    path: string,
    linkText: string,
  ): Promise<ResolveDirectResult> {
    const text = linkText.replace(/\\/g, '/');
    if (isRefsLinkText(text) && isSafeRefName(text)) {
      return { kind: 'symbolic', target: text as RefName };
    }
    return resolveFollowed(name, path);
  }

  /**
   * The file a non-refname symlink points to, read fresh on every call — for `HEAD`, never
   * slotted: the HEAD slot's identity is the link's own `lstat`, which a rewrite of the
   * followed target does not change. An absent or directory target is a missing ref, never
   * the packed value: git's followed read ends there.
   */
  async function resolveFollowed(name: RefName, path: string): Promise<ResolveDirectResult> {
    try {
      if ((await ctx.fs.stat(path)).isDirectory) return MISSING;
      const content = await readEscapedUtf8(ctx.fs, path);
      return fromFollowedContent(name, content, ctx.hashConfig.hexLength);
    } catch (err) {
      if (isFileNotFound(err)) return MISSING;
      throw err;
    }
  }

  /** The regular file at `path`, through a handle that refuses a symbolic
   *  link: its `fstat` also tells a directory apart. */
  async function readRegularLeaf(path: string): Promise<LooseLeaf> {
    const handle = await ctx.fs.openWithNoFollow(path, 'read');
    try {
      const stat = await handle.stat();
      if (stat.isDirectory) return NO_LEAF;
      const buffer = new Uint8Array(stat.size);
      const length = await handle.read(buffer, 0, stat.size, 0);
      return { kind: 'content', content: decodeEscapingInvalid(buffer.subarray(0, length)) };
    } finally {
      await handle.close();
    }
  }

  /**
   * `name`'s loose leaf, once a probe found something at `path`. git `lstat`s
   * before it reads; a no-follow open asks the same question within the calls
   * a plain read already makes, so only a refused open pays more:
   * `PERMISSION_DENIED` one `lstat`, to tell a link from an unreadable file,
   * and any other refusal — an adapter without the open, a regular file in the
   * path — the plain reader, which decides those.
   */
  async function readLooseLeaf(path: string): Promise<LooseLeaf> {
    try {
      return await readRegularLeaf(path);
    } catch (err) {
      return leafAfterRefusedOpen(path, err);
    }
  }

  async function leafAfterRefusedOpen(path: string, err: unknown): Promise<LooseLeaf> {
    const code = errorCodeOf(err);
    if (code === 'FILE_NOT_FOUND') return NO_LEAF;
    // A regular file in the path is no such ref — git's `lstat` leaves the
    // read there, so `packed-refs` is never consulted for the name (the same
    // stop a followed link's absent target makes). Only the WRITE side turns
    // it into `'<p>' exists; cannot create '<n>'`.
    if (code === 'NOT_A_DIRECTORY') return BLOCKED_LEAF;
    if (code === PERMISSION_DENIED_CODE && (await ctx.fs.lstat(path)).isSymbolicLink) {
      return SYMLINK_LEAF;
    }
    if (!PLAIN_READER_CODES.has(code)) throw err;
    const content = await readLooseContentAt(path);
    return content === undefined ? NO_LEAF : { kind: 'content', content };
  }

  async function resolvePacked(name: RefName): Promise<ResolveDirectResult> {
    const entry = (await loadPackedRefs()).byName().get(name);
    return entry === undefined ? MISSING : { kind: 'direct', id: entry.id };
  }

  /**
   * Whether nothing is reachable at `path` — answered by a refusal-free probe,
   * so a missing ref, the common dwim miss, never builds an error. An adapter
   * without `tryLstat` — the probe every cheaper one refines — leaves every
   * case to the open, which decides it.
   */
  async function isLooseMiss(path: string): Promise<boolean> {
    if (ctx.fs.tryLstat === undefined) return false;
    return (await lstatIfReachable(ctx.fs, path)) === undefined;
  }

  /**
   * Whether a loose miss below `dir` was git's `ENOTDIR` — a regular file in
   * its directory chain — rather than a plain absence. `dir`'s `stat`
   * re-resolves that chain; only an absent `dir` climbs on toward `root`,
   * since a file system that reports a regular file in the path as absent
   * (Windows) can only be answered by the ancestor the file stands at.
   */
  async function isBlockedAt(dir: string, root: string): Promise<boolean> {
    try {
      return !(await ctx.fs.stat(dir)).isDirectory;
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'NOT_A_DIRECTORY') return true;
      if (code !== 'FILE_NOT_FOUND') throw err;
    }
    return dir !== root && isBlockedAt(dirname(dir), root);
  }

  /**
   * `packed-refs`' entry for a name whose loose file missed. Under the same
   * directory as `packed-refs`, a miss of `packed-refs` itself is told from
   * nothing: a regular file in that directory's chain blocks the loose path
   * too, and a blocked name is missing whatever `packed-refs` holds.
   */
  async function packedEntryAfterMiss(
    name: RefName,
    dir: string,
  ): Promise<PackedRefEntry | undefined> {
    const probe = dir === commonGitDir(ctx) ? lstatIfReachable : lstatIfPresent;
    return (await loadPackedRefs(probe)).byName().get(name);
  }

  /**
   * git's `files_read_raw_ref` after a failed `lstat`: only `ENOENT` reads
   * `packed-refs`. Both causes agree whenever `packed-refs` has no answer, so
   * the cause is asked only when it holds the name — or faults, which a
   * blocked name never reaches.
   */
  async function resolveAfterLooseMiss(
    name: RefName,
    dir: string,
    path: string,
  ): Promise<ResolveDirectResult> {
    const entry = await packedEntryAfterMiss(name, dir).catch(async (err: unknown) => {
      if (await isBlockedAt(dirname(path), dir)) return undefined;
      throw err;
    });
    if (entry === undefined || (await isBlockedAt(dirname(path), dir))) return MISSING;
    return { kind: 'direct', id: entry.id };
  }

  /** `packed-refs`' answer for a name that has no loose path. A regular file above the name
   *  still hides it, so the deepest directory that has a path is asked about. */
  async function resolveWithoutPath(
    name: RefName,
    dir: string,
    loose: string,
  ): Promise<ResolveDirectResult> {
    const packed = await resolvePacked(name);
    if (packed.kind === 'missing') return MISSING;
    return (await isBlockedAt(deepestPath(loose), dir)) ? MISSING : packed;
  }

  /**
   * Where every read and write route looks: the loose file and its lock in the
   * store the name selects, while the packed fallback keeps the full name, as
   * git does.
   */
  const location = (name: RefName): RefLocation => refLocation(ctx, name);

  /** The log file every reflog route reads and writes, in the store `location` picks. */
  const reflogOf = (name: RefName): string => refReflogPath(ctx, name);

  const hasLoosePath = (name: RefName): boolean => hasPath(ctx.fs, name);

  const assertStorable = (names: ReadonlyArray<RefName>): void => assertLoosePaths(ctx.fs, names);

  /** Whether `loose` is this worktree's `HEAD` file, whichever name reached it. */
  const isHeadFile = (loose: string): boolean => loose === `${ctx.layout.gitDir}/HEAD`;

  const resolveDirect = (name: RefName): Promise<ResolveDirectResult> =>
    name === HEAD_NAME ? resolveHeadDirect() : resolveDirectAt(name, location(name));

  async function resolveDirectAt(
    name: RefName,
    { dir, loose }: RefLocation,
  ): Promise<ResolveDirectResult> {
    if (!hasLoosePath(name)) return resolveWithoutPath(name, dir, loose);
    if (await isLooseMiss(loose)) return resolveAfterLooseMiss(name, dir, loose);
    const leaf = await readLooseLeaf(loose);
    if (leaf.kind === 'symlink') {
      return resolveSymlinkedRef(name, loose, await ctx.fs.readlink(loose));
    }
    if (leaf.kind === 'content') {
      return fromNamedContent(
        name,
        leaf.content,
        ctx.hashConfig.hexLength,
        unparseableLooseContent,
      );
    }
    if (leaf.kind === 'blocked') return MISSING;
    return resolvePacked(name);
  }

  async function resolveListed(name: RefName): Promise<ResolveDirectResult> {
    try {
      return await resolveDirect(name);
    } catch (err) {
      if (await isSymrefToNoName(name, err)) return MISSING;
      if (!isPathTooLong(err) || (await isLooseFileListed(name))) throw err;
      const packed = await resolvePacked(name);
      if (packed.kind === 'missing') throw err;
      return packed;
    }
  }

  /** Whether `err` refused a loose symbolic ref for its target, which is no ref name. git keeps
   *  that ref symbolic, so its iterators leave it out where a broken one stops them. A link is
   *  followed, as the read that threw did. */
  async function isSymrefToNoName(name: RefName, err: unknown): Promise<boolean> {
    if (errorDataCode(err) !== 'INVALID_REF') return false;
    const content = await readEscapedUtf8(ctx.fs, location(name).loose);
    return readLooseBody(content, ctx.hashConfig.hexLength).kind === 'symbolic';
  }

  /** Whether the directory of a loose file too long to read shows that file: its value is the
   *  ref's, and the packed one is stale. */
  async function isLooseFileListed(name: RefName): Promise<boolean> {
    if (!hasLoosePath(name)) return false;
    const { loose } = location(name);
    const dir = dirname(loose);
    try {
      const leaf = loose.slice(dir.length + 1);
      return (await ctx.fs.readdir(dir)).some((entry) => entry.name === leaf);
    } catch (err) {
      if (isAbsent(err) || isPathTooLong(err)) return false;
      throw err;
    }
  }

  /** git's loose iterator takes a symbolic link entry's followed type: a
   *  directory is descended, a regular file listed, and a link that does not
   *  resolve or reaches anything else dropped. */
  async function followedEntryKind(path: string): Promise<ListedKind> {
    try {
      const target = await ctx.fs.stat(path);
      if (target.isDirectory) return 'directory';
      return target.isFile ? 'ref' : 'unlisted';
    } catch (err) {
      if (UNRESOLVABLE_LINK_CODES.has(errorCodeOf(err))) return 'unlisted';
      throw err;
    }
  }

  /** git's loose iterator lists a regular file only: a pipe or socket is never a ref. */
  const entryKind = (entry: DirEntry): ListedKind => {
    if (entry.isDirectory) return 'directory';
    return entry.isFile ? 'ref' : 'unlisted';
  };

  /** git's loose iterator drops a directory it cannot open, a refs root included, and carries
   *  on; the opening routes already refuse the repositories git refuses. */
  async function readdirOrSkip(dir: string): Promise<ReadonlyArray<DirEntry>> {
    try {
      return await ctx.fs.readdir(dir);
    } catch (err) {
      if (errorCodeOf(err) === PERMISSION_DENIED_CODE) return [];
      throw err;
    }
  }

  /** Recursively walk one `refs/**` root, composing slash-joined ref names as it descends. */
  async function walkRefDir(dir: string, prefix: string): Promise<ReadonlyArray<RefName>> {
    const entries = (await readdirOrSkip(dir)).filter((e) => !isSkippedByLooseIterator(e.name));
    const names: RefName[] = [];
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      const rel = `${prefix}/${entry.name}`;
      const kind = entry.isSymbolicLink ? await followedEntryKind(path) : entryKind(entry);
      if (kind === 'ref') names.push(rel as RefName);
      if (kind !== 'directory') continue;
      for (const name of await walkRefDir(path, rel)) names.push(name);
    }
    return names;
  }

  const matchesPrefix = (name: RefName, prefix: RefName | undefined): boolean =>
    prefix === undefined || name.startsWith(prefix);

  /**
   * The deepest `refs/**` subdirectory `prefix` can push the walk down to
   * before a `startsWith` filter is still needed — the directory whose
   * children are exactly `matchesPrefix`'s search space, one whole path
   * segment at a time. `undefined` when `prefix` diverges from `refs/`
   * before consuming it (nothing under `refs/**` can ever match) or names a
   * directory that has no path, skipping the walk entirely; never deeper than `refs/` itself, since `prefix` may
   * end mid-segment (`refs/heads/fea`) or shorter than the tree
   * (`undefined`, or a prefix of `'refs'` itself) — both of which still need
   * every sibling `matchesPrefix` alone was already filtering.
   */
  function refsWalkRoot(prefix: RefName | undefined): { readonly relative: string } | undefined {
    if (prefix === undefined || prefix.length <= REFS_DIR.length) {
      return REFS_DIR.startsWith(prefix ?? '') ? { relative: REFS_DIR } : undefined;
    }
    if (!prefix.startsWith(`${REFS_DIR}/`)) return undefined;
    const afterRefs = prefix.slice(REFS_DIR.length + 1);
    const lastSlash = afterRefs.lastIndexOf('/');
    const completeSegments = lastSlash === -1 ? '' : afterRefs.slice(0, lastSlash);
    const relative = completeSegments === '' ? REFS_DIR : `${REFS_DIR}/${completeSegments}`;
    return hasLoosePath(relative as RefName) ? { relative } : undefined;
  }

  /** `HEAD` itself, when it both matches `prefix` and actually exists — the
   *  `exists` probe is skipped entirely once the prefix already rules it
   *  out. */
  async function headCandidate(prefix: RefName | undefined): Promise<RefName | undefined> {
    if (!matchesPrefix(HEAD_NAME, prefix)) return undefined;
    return (await ctx.fs.exists(`${ctx.layout.gitDir}/HEAD`)) ? HEAD_NAME : undefined;
  }

  /** The directories to walk for `relative`: the common dir's copy and, in a linked worktree,
   *  the own gitdir's per-worktree namespaces only — git opens `refs/bisect`, `refs/rewritten`
   *  and `refs/worktree` there directly and never reads the own `refs` root. */
  function refsWalkTargets(relative: string): ReadonlyArray<WalkTarget> {
    const own = `${ctx.layout.gitDir}/${relative}`;
    const common = `${commonGitDir(ctx)}/${relative}`;
    const shared = (root: string): WalkTarget => ({
      root,
      relative,
      ownNamespace: false,
      entry: `${commonGitDir(ctx)}/${REFS_DIR}`,
    });
    if (own === common) return [shared(own)];
    return [...ownWalkTargets(relative), shared(common)];
  }

  function ownWalkTargets(relative: string): ReadonlyArray<WalkTarget> {
    const namespaces = PER_WORKTREE_PREFIXES.map((namespace) => namespace.slice(0, -1));
    const inside = (namespace: string): boolean =>
      relative === namespace || relative.startsWith(`${namespace}/`);
    const target = (rel: string, namespace: string): WalkTarget => ({
      root: `${ctx.layout.gitDir}/${rel}`,
      relative: rel,
      ownNamespace: true,
      entry: `${ctx.layout.gitDir}/${namespace}`,
    });
    if (relative === REFS_DIR) return namespaces.map((namespace) => target(namespace, namespace));
    const holder = namespaces.find(inside);
    return holder === undefined ? [] : [target(relative, holder)];
  }

  /**
   * Every name under one `refs/**` root matching `prefix`, or `[]` when the
   * root doesn't exist OR isn't a directory — the per-root half of {@link
   * walkAllLooseRefNames}. `refsWalkRoot` pushes the walk down to the
   * deepest COMPLETE prefix segment, which can land on a path that is
   * itself a loose ref FILE rather than a `refs/**` directory (a D/F
   * transition mid-fetch, or simply `refs/remotes/origin` colliding with a
   * ref literally named that). The pre-prefix-push-down shape (a whole-tree
   * walk plus a `startsWith` filter) silently contributed nothing for a
   * root like that too — `ctx.fs.exists` alone can't tell the two shapes
   * apart, since it answers `true` for a file just as readily as a
   * directory, so this checks `stat().isDirectory` instead.
   */
  async function walkRefsRoot(
    root: string,
    relative: string,
    prefix: RefName | undefined,
  ): Promise<ReadonlyArray<RefName>> {
    let stat: FileStat;
    try {
      stat = await ctx.fs.stat(root);
    } catch (err) {
      if (isFileNotFound(err)) return [];
      throw err;
    }
    if (!stat.isDirectory) return [];
    const names: RefName[] = [];
    for (const name of await walkRefDir(root, relative)) {
      if (matchesPrefix(name, prefix)) names.push(name);
    }
    return names;
  }

  /** The directories git reads on its way from the target's entry down to the one it lists:
   *  none when the jump landed on the entry itself. */
  function ancestorsOf(target: WalkTarget): ReadonlyArray<string> {
    const below = target.root.slice(target.entry.length);
    if (below === '') return [];
    const cuts = [...below.matchAll(/\//g)].map((match) => match.index).filter((at) => at > 0);
    return [target.entry, ...cuts.map((at) => target.entry + below.slice(0, at))];
  }

  /** git reaches a directory only by reading every one above it, so a refusal or an absence
   *  on the way hides everything below. */
  async function ancestorsReadable(target: WalkTarget): Promise<boolean> {
    for (const dir of ancestorsOf(target)) {
      try {
        await ctx.fs.readdir(dir);
      } catch (err) {
        if (errorCodeOf(err) === PERMISSION_DENIED_CODE || isFileNotFound(err)) return false;
        throw err;
      }
    }
    return true;
  }

  /** A per-worktree namespace git cannot search is simply not listed. */
  async function walkTarget(
    target: WalkTarget,
    prefix: RefName | undefined,
  ): Promise<ReadonlyArray<RefName>> {
    try {
      if (!(await ancestorsReadable(target))) return [];
      return await walkRefsRoot(target.root, target.relative, prefix);
    } catch (err) {
      if (target.ownNamespace && UNSEARCHABLE_OWN_CODES.has(errorCodeOf(err))) return [];
      throw err;
    }
  }

  /**
   * Every loose ref name this Context can see matching `prefix`: `HEAD`
   * (when it matches) plus a walk of `refs/**` under both the worktree's own
   * gitdir and the common dir (the two roots collapse into a single walk
   * when they're the same directory), pushed down to {@link refsWalkRoot}'s
   * subdirectory rather than always walking the whole tree and filtering
   * every name afterward — `branchList`/`tagList`'s own single-level
   * `readdir` shape, generalised to an arbitrary prefix depth. A name found
   * under a root other than the one {@link location} serves it from is no ref
   * of this worktree and is dropped.
   */
  async function walkAllLooseRefNames(
    prefix: RefName | undefined,
  ): Promise<ReadonlyArray<RefName>> {
    const names: RefName[] = [];
    const head = await headCandidate(prefix);
    if (head !== undefined) names.push(head);
    const root = refsWalkRoot(prefix);
    if (root === undefined) return names;
    for (const target of refsWalkTargets(root.relative)) {
      // Loop form, not `names.push(...names)` — `walkRefDir`'s own reason
      // twelve lines above applies here too: V8 caps spread-call argument
      // counts (~10^5), which a large unpacked ref space (a mirror's
      // `refs/pull/*`, a fetch not yet followed by `pack-refs`) can exceed.
      for (const name of await walkTarget(target, prefix)) {
        if (target.root === `${location(name).dir}/${target.relative}`) names.push(name);
      }
    }
    return names;
  }

  async function collectCandidateNames(prefix: RefName | undefined): Promise<ReadonlySet<RefName>> {
    const names = new Set<RefName>();
    for (const name of await walkAllLooseRefNames(prefix)) {
      names.add(name);
    }
    const packed = await loadPackedRefs();
    for (const entry of packed.entries) {
      if (matchesPrefix(entry.name, prefix)) names.add(entry.name);
    }
    return names;
  }

  /**
   * Resolve one candidate name, or `undefined` when it isn't a usable ref
   * (fails to parse — `verifyIntegrity()` reports that case on its own terms
   * — or resolves to nothing). Excluding it here, rather than aborting,
   * keeps one bad entry from taking down enumeration of every OTHER ref.
   */
  async function resolveEntry(name: RefName): Promise<RefEntry | undefined> {
    let value: ResolveDirectResult;
    try {
      value = await resolveDirect(name);
    } catch (err) {
      if (err instanceof TsgitError) return undefined;
      throw err;
    }
    return value.kind === 'missing' ? undefined : { name, value };
  }

  /**
   * Every candidate name's resolved entry, EXCEPT a packed-only name never
   * pays the loose-miss probe (`readUtf8` ENOENT) `resolveEntry` would cost
   * it: `looseNames` (from `walkAllLooseRefNames`) resolve through {@link
   * resolveEntry} as before — pooled through the `ioBound` bucket, since
   * each is an independent read — and a packed entry not shadowed by one of
   * them is built straight from `loadPackedRefs`'s own snapshot —
   * byte-for-byte what `resolveDirect` returns for it today, without the
   * read or the `byName()` `Map` build. `boundedMapFor` preserves input
   * order, so pooling changes completion order only; the result is sorted
   * after regardless, matching {@link listRefs}'s contract.
   */
  async function listRefs(prefix?: RefName): Promise<readonly RefEntry[]> {
    const looseNames = await walkAllLooseRefNames(prefix);
    const resolved = await boundedMapFor(ctx, 'ioBound', looseNames, resolveEntry);
    const entries = resolved.filter((entry): entry is RefEntry => entry !== undefined);
    const looseSet = new Set(looseNames);
    const packed = await loadPackedRefs();
    for (const entry of packed.entries) {
      if (matchesPrefix(entry.name, prefix) && !looseSet.has(entry.name)) {
        entries.push({ name: entry.name, value: { kind: 'direct', id: entry.id } });
      }
    }
    return entries.sort(byName);
  }

  async function listRefNames(prefix?: RefName): Promise<readonly RefName[]> {
    return [...(await collectCandidateNames(prefix))].sort(compareRefNames);
  }

  /** git's ref-store check walks `refs/**` by dirent type and never follows a
   *  link: a link reports itself and its realpath's referent, nothing beneath it;
   *  a link whose realpath fails ends the whole check. */
  async function walkIntegrity(dir: string, prefix: string, run: IntegrityRun): Promise<void> {
    const entries = await readdirForIntegrity(dir, run.findings);
    await walkIntegrityEntries(dir, prefix, entries ?? [], run);
  }

  /** The `refs` root git iterates as a whole: when it cannot be opened the iteration itself
   *  fails, where a directory below it is only warned about. */
  async function walkIntegrityRoot(store: IntegrityStore, run: IntegrityRun): Promise<void> {
    const root = `${store.gitDir}/${REFS_DIR}`;
    const kind = await rootKind(root);
    // Stryker disable next-line ConditionalExpression: equivalent — an absent root's listing fails FILE_NOT_FOUND, which readdirForIntegrity passes over as an empty listing, so the walk reports nothing either way.
    if (kind === 'absent') return;
    if (kind === 'not-a-directory') {
      run.findings.push({ msgId: 'refsWalkFailed', path: root, reason: 'NOT_A_DIRECTORY' });
      return;
    }
    const entries = await readdirForIntegrity(root, run.findings);
    if (entries === undefined) {
      run.findings.push({ msgId: 'refsWalkFailed', path: root, reason: 'PERMISSION_DENIED' });
      return;
    }
    await walkIntegrityEntries(root, `${store.prefix}${REFS_DIR}`, entries, run);
  }

  /** A link at the root is not followed, whatever it points at. */
  async function rootKind(root: string): Promise<RootKind> {
    try {
      const stat = await ctx.fs.lstat(root);
      return stat.isDirectory && !stat.isSymbolicLink ? 'directory' : 'not-a-directory';
    } catch (err) {
      if (errorCodeOf(err) === 'FILE_NOT_FOUND') return 'absent';
      throw err;
    }
  }

  async function walkIntegrityEntries(
    dir: string,
    prefix: string,
    entries: ReadonlyArray<DirEntry>,
    run: IntegrityRun,
  ): Promise<void> {
    for (const entry of entries) {
      if (run.ended) return;
      await walkIntegrityEntry(entry, dir, prefix, run);
    }
  }

  /** One entry of git's walk: its `lstat` where git takes one up front, the `.lock` skip, then
   *  a directory descended or a file judged. */
  async function walkIntegrityEntry(
    entry: DirEntry,
    dir: string,
    prefix: string,
    run: IntegrityRun,
  ): Promise<void> {
    const path = `${dir}/${entry.name}`;
    const name = `${prefix}/${entry.name}` as RefName;
    if (!isStatDeferred(entry, name) && (await statSkipsEntry(path, run.findings))) return;
    if (isSkippedLockFile(entry)) return;
    if (entry.isDirectory) await walkIntegrity(path, name, run);
    else await judgeEntry(entry, name, path, run);
  }

  /** git's directory iterator `lstat`s every entry before judging it. A regular file whose
   *  name passes the check is left to the read that follows: its refusal is the same
   *  `failed to stat` at the same position, without a second call per ref. Anything else — a
   *  directory, a link, a file of another type, a name the check rejects (a `.lock` name among
   *  them) — is stat'd here, so the refusal comes before a verdict git never reaches. */
  const isStatDeferred = (entry: DirEntry, name: RefName): boolean =>
    entry.isFile && isSafeRefName(name);

  /** git's refs-verify walk skips a `.lock` file by its name once the iterator has stat'd it;
   *  a directory of that name is walked. */
  const isSkippedLockFile = (entry: DirEntry): boolean =>
    !entry.isDirectory && isSkippedByRefsVerify(entry.name);

  /** git's `files_fsck_ref` on one entry: a file type it never opens, then the name, then the
   *  content — a link's content being its referent. */
  async function judgeEntry(
    entry: DirEntry,
    name: RefName,
    path: string,
    run: IntegrityRun,
  ): Promise<void> {
    if (!entry.isFile && !entry.isSymbolicLink) {
      run.findings.push({ ref: name, msgId: 'badRefFiletype' });
      return;
    }
    if (!isSafeRefName(name)) run.findings.push({ ref: name, msgId: 'badRefName' });
    if (!entry.isSymbolicLink) {
      run.findings.push(...(await looseBodyFindingsAt(name, path)));
      return;
    }
    run.findings.push({ ref: name, msgId: 'symlinkRef' });
    await linkReferentFindings(run, name, path);
  }

  /** git's directory iterator `lstat`s every entry before judging it, and skips the entry
   *  whatever it is when that fails: a refusal, or a parent that became a file meanwhile, is
   *  warned as `failed to stat`; an entry gone by then — a lock file a concurrent writer
   *  removed — is passed over without a word. */
  async function statSkipsEntry(path: string, findings: RefIntegrityFinding[]): Promise<boolean> {
    try {
      await ctx.fs.lstat(path);
      return false;
    } catch (err) {
      const reason = warnedPathReasonOf(err);
      if (reason === undefined) return true;
      findings.push({ msgId: 'unreadableRefPath', operation: 'stat', path, reason });
      return true;
    }
  }

  /** The faults git's iterator warns about and walks past: a refusal, or a path component that
   *  is no longer a directory. `undefined` for an entry that vanished, passed over in silence;
   *  anything else is rethrown — git skips it too, but a fault this store cannot name is not
   *  one it reports as a warning. */
  function warnedPathReasonOf(err: unknown): UnreadablePathReason | undefined {
    const code = errorCodeOf(err);
    if (code === 'FILE_NOT_FOUND') return undefined;
    if (code === PERMISSION_DENIED_CODE || code === NOT_A_DIRECTORY_CODE) return code;
    throw err;
  }

  /** git strips its gitdir as spelled, never resolved: a gitdir reached through a link, or
   *  a `.git` that links to a store, leaves every referent absolute. Without the spelling the
   *  layout carries, the directories above the gitdir are physical (git's own cwd is) and the
   *  last component is left alone. */
  async function gitDirToStrip(): Promise<string> {
    const { gitDirSpelling, gitDir } = ctx.layout;
    if (gitDirSpelling !== undefined) return gitDirSpelling;
    const cut = gitDir.lastIndexOf('/');
    if (cut <= 0) return gitDir;
    const parent = await realPathOutcomeOf(ctx, gitDir.slice(0, cut));
    return parent.kind === 'resolved' ? `${parent.path}${gitDir.slice(cut)}` : gitDir;
  }

  /** The link's facts come from its realpath, not its text: the referent is the realpath
   *  relative to the gitdir, or the absolute realpath outside it. */
  async function linkReferentFindings(
    run: IntegrityRun,
    ref: RefName,
    linkPath: string,
  ): Promise<void> {
    const outcome = await realPathOutcomeOf(ctx, linkPath);
    if (outcome.kind === 'failed') {
      run.ended = true;
      run.findings.push({ ref, msgId: 'refsVerifyEnded', ...endOf(outcome) });
      return;
    }
    run.strippedGitDir ??= gitDirToStrip();
    run.findings.push(
      ...referentFindings(
        ref,
        referentOf(outcome.path, await run.strippedGitDir, ctx.windowsPathSyntax === true),
      ),
    );
  }

  /** The order git's own `readdir` sees, where the adapter can give it: it decides which
   *  findings a dying link loses and which garbage root ref is reported first. */
  function readdirInOsOrder(dir: string): Promise<ReadonlyArray<DirEntry>> {
    return (ctx.fs.readdirInOsOrder ?? ctx.fs.readdir).call(ctx.fs, dir);
  }

  /** git warns `error opening directory` for a directory the permissions refuse, or that
   *  became a file meanwhile, and carries on with its siblings; one gone by then is passed
   *  over in silence. `undefined` says the directory could not be opened. */
  async function readdirForIntegrity(
    dir: string,
    findings: RefIntegrityFinding[],
  ): Promise<ReadonlyArray<DirEntry> | undefined> {
    try {
      return await readdirInOsOrder(dir);
    } catch (err) {
      const reason = warnedPathReasonOf(err);
      if (reason === undefined) return [];
      findings.push({ msgId: 'unreadableRefPath', operation: 'open-directory', path: dir, reason });
      return undefined;
    }
  }

  /** git `lstat`s a ref file before reading it; this store reads a safe regular file first
   *  and reconstructs the verdict from the failure: one gone is passed over, a parent turned
   *  file meanwhile is git's `failed to stat`, and a refused read is its `cannot read ref
   *  file` — unless the `lstat` is refused too, which alone can tell a denied file from a
   *  denied directory above it. */
  async function readLooseContentOrRefusal(name: RefName, path: string): Promise<LooseReadOutcome> {
    try {
      return { kind: 'read', raw: await readEscapedUtf8(ctx.fs, path) };
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === NOT_A_DIRECTORY_CODE) return statRefusalOf(path, code);
      if (code === PERMISSION_DENIED_CODE) return refusedReadOf(name, path);
      if (await readsAsNoLooseRef(path, err)) return ABSENT_READ;
      throw err;
    }
  }

  async function refusedReadOf(name: RefName, path: string): Promise<LooseReadOutcome> {
    try {
      await ctx.fs.lstat(path);
    } catch (statErr) {
      if (errorCodeOf(statErr) !== PERMISSION_DENIED_CODE) throw statErr;
      return statRefusalOf(path, PERMISSION_DENIED_CODE);
    }
    return {
      kind: 'refused',
      finding: { ref: name, msgId: 'cannotReadRef', path, reason: PERMISSION_DENIED_CODE },
    };
  }

  /** `name`'s loose-body verdicts, in git's order. A malformed body is `badRefContent`;
   *  an oid with no LOOSE object behind it is `badRefOid`; a `ref:` body is judged on its
   *  referent alone, each fact independent. A pack-registry probe (multi-pack-index,
   *  delta bases…) belongs to a caller's own reachability audit, not this
   *  grammar check — fsck's refs-verify pass runs its own OID-presence check
   *  against its scan-scoped universe once no `badRefContent` finding has
   *  already flagged this ref. */
  async function looseBodyFindingsAt(
    name: RefName,
    path: string,
  ): Promise<readonly RefIntegrityFinding[]> {
    const outcome = await readLooseContentOrRefusal(name, path);
    if (outcome.kind === 'refused') return [outcome.finding];
    if (outcome.kind === 'absent') return [];
    const body = readLooseBody(outcome.raw, ctx.hashConfig.hexLength);
    if (body.kind === 'unparseable') return [{ ref: name, msgId: 'badRefContent' }];
    if (body.kind === 'symbolic') {
      return [
        ...symbolicBodyNotices(name, body),
        ...headTargetFindings(name, body.referent),
        ...referentFindings(name, body.referent),
      ];
    }
    const notices = directBodyNotices(name, body);
    if (await ctx.fs.exists(looseObjectPath(commonGitDir(ctx), body.id))) return notices;
    return [...notices, { ref: name, msgId: 'badRefOid', target: body.id }];
  }

  function symbolicBodyNotices(
    ref: RefName,
    body: Extract<LooseBody, { readonly kind: 'symbolic' }>,
  ): readonly RefIntegrityFinding[] {
    const notices: RefIntegrityFinding[] = [];
    if (body.missingNewline) notices.push({ ref, msgId: 'refMissingNewline' });
    if (body.trailingWhitespace) notices.push({ ref, msgId: 'trailingRefContent' });
    return notices;
  }

  function headTargetFindings(ref: RefName, referent: string): readonly RefIntegrityFinding[] {
    if (bareStoreRefName(ref) !== 'HEAD' || isBranchReferent(referent)) return [];
    return [{ ref, msgId: 'badHeadTarget', referent }];
  }

  function directBodyNotices(
    ref: RefName,
    body: Extract<LooseBody, { readonly kind: 'direct' }>,
  ): readonly RefIntegrityFinding[] {
    if (body.missingNewline) return [{ ref, msgId: 'refMissingNewline' }];
    if (body.trailing === undefined) return [];
    return [{ ref, msgId: 'trailingRefContent', trailing: body.trailing }];
  }

  function referentFindings(ref: RefName, referent: string): readonly RefIntegrityFinding[] {
    const findings: RefIntegrityFinding[] = [];
    if (!isValidSymrefReferent(referent)) {
      findings.push({ ref, msgId: 'badReferentName', referent });
    }
    if (isOutsideRefsNamespace(referent)) {
      findings.push({ ref, msgId: 'symrefTargetIsNotARef', referent });
    }
    return findings;
  }

  async function verifyIntegrity(): Promise<readonly RefIntegrityFinding[]> {
    const run: IntegrityRun = { findings: [], ended: false };
    for (const store of await integrityStores()) {
      if (run.ended) break;
      await walkIntegrityRoot(store, run);
      if (!run.ended) run.findings.push(...(await rootRefFindings(store)));
    }
    return run.findings;
  }

  /** The main store first, then every linked worktree's, in the order git lists them. */
  async function integrityStores(): Promise<ReadonlyArray<IntegrityStore>> {
    const linked = (await linkedWorktreeAdmins(ctx)).map(({ id, adminDir }) => ({
      gitDir: adminDir,
      prefix: linkedWorktreeRefPrefix(id),
    }));
    return [{ gitDir: commonGitDir(ctx), prefix: '' }, ...linked];
  }

  /** git checks every root ref after the `refs/` walk, in the gitdir's listing order. */
  async function rootRefFindings(store: IntegrityStore): Promise<readonly RefIntegrityFinding[]> {
    const findings: RefIntegrityFinding[] = [];
    const entries = await listRootEntries(store.gitDir);
    if (entries === undefined) return [{ msgId: 'rootRefsUnreadable', path: store.gitDir }];
    for (const entry of entries) {
      const path = `${store.gitDir}/${entry.name}`;
      if (!isRootRefName(entry.name) || !(await isRegularRootRef(entry, path))) continue;
      findings.push(...(await rootRefFacts(store, entry.name, path)));
    }
    return findings;
  }

  /** git's entry-type probe with links followed: a regular file, or a link whose target is one; a
   *  target the stat cannot reach is passed over. */
  async function isRegularRootRef(entry: DirEntry, path: string): Promise<boolean> {
    if (!entry.isSymbolicLink) return entry.isFile;
    try {
      return (await ctx.fs.stat(path)).isFile;
    } catch (err) {
      if (UNRESOLVABLE_LINK_CODES.has(errorCodeOf(err))) return false;
      throw err;
    }
  }

  /** A linked store's root ref carries its `worktrees/<id>/` prefix into git's name check; the
   *  main store's bare root names are exempt. */
  async function rootRefFacts(
    store: IntegrityStore,
    entryName: string,
    path: string,
  ): Promise<readonly RefIntegrityFinding[]> {
    const ref = `${store.prefix}${entryName}` as RefName;
    const nameFacts: RefIntegrityFinding[] =
      store.prefix !== '' && !isSafeRefName(ref) ? [{ ref, msgId: 'badRefName' }] : [];
    return [...nameFacts, ...(await looseBodyFindingsAt(ref, path))];
  }

  async function listRootEntries(gitDir: string): Promise<ReadonlyArray<DirEntry> | undefined> {
    try {
      return await readdirInOsOrder(gitDir);
    } catch (err) {
      if (errorCodeOf(err) !== PERMISSION_DENIED_CODE) throw err;
      return undefined;
    }
  }

  /** CAS guard shared by `set` / `setSymbolic` / `delete` — a no-op when `expected` is absent. */
  async function checkExpected(
    name: RefName,
    expected: ObjectId | 'absent' | undefined,
  ): Promise<void> {
    if (expected === undefined) return;
    const current = await resolveDirect(name);
    const actual = current.kind === 'direct' ? current.id : 'absent';
    if (expected !== actual) throw refUpdateConflict(name, expected, actual);
  }

  /** Append `reflog` through the shared gate — a no-op when no entry accompanies this update. */
  async function applyReflog(name: RefName, reflog: ReflogAppend | undefined): Promise<void> {
    if (reflog === undefined) return;
    await recordRefUpdate(ctx, name, reflog.oldId, reflog.newId, reflog.message, {
      unconditional: reflog.unconditional === true,
    });
  }

  /** Remove `name`'s reflog file. A no-op when the file is absent, or when
   *  a directory — the logs of refs under `name` — sits at its path. */
  async function removeReflogFile(name: RefName): Promise<void> {
    await rmUnlessDirectory(reflogOf(name));
  }

  /** Removes the file or link at `path`; nothing when the path is absent or
   *  a directory — git's unlink leaves a directory in place, even an empty
   *  one. */
  async function rmUnlessDirectory(path: string): Promise<void> {
    if (await hasLooseFile(path)) await ctx.fs.rm(path);
  }

  /** What sits at `path` without following a link there, telling a link apart
   *  from a regular file — `absent` also when a component above it is a
   *  regular file. One `lstat`, the same call {@link leafKind} makes. */
  async function looseLeafKind(path: string): Promise<LooseLeafKind> {
    try {
      return leafKindOf(await lstatIfPresent(ctx.fs, path));
    } catch (err) {
      if (NOT_A_DIRECTORY_PATH_CODES.has(errorCodeOf(err))) return 'absent';
      throw err;
    }
  }

  /** {@link looseLeafKind} for a caller that treats a link as the file it is
   *  on disk — every write and delete path, which renames or unlinks either
   *  the same way. */
  async function leafKind(path: string): Promise<PathKind> {
    const kind = await looseLeafKind(path);
    return kind === 'link' ? 'file' : kind;
  }

  /** Whether a file or link — never a directory — sits at `path`: `false`
   *  when the path, or a component above it, is absent or a regular file.
   *  git's loose-ref readers treat a directory there (`EISDIR`) and a file
   *  in its path (`ENOTDIR`) as no loose ref. */
  async function hasLooseFile(path: string): Promise<boolean> {
    return (await leafKind(path)) === 'file';
  }

  /**
   * Replace `name`'s reflog with exactly `entries` — the files backend's
   * whole-file rewrite. `runExpire` runs this on every ref on every call, so
   * a torn write here would be routine rather than rare; locked-then-renamed
   * through {@link atomicWriteFile}, the same shape git itself takes for a
   * reflog rewrite. Serializes in BYTES: an entry carrying `raw` (parsed
   * from disk) re-emits its verbatim on-disk identity/message slices
   * instead of round-tripping through a decode/re-encode that would mangle
   * non-UTF-8 content.
   */
  async function applyReflogReplace(
    update: Extract<RefUpdate, { kind: 'reflogReplace' }>,
  ): Promise<void> {
    const content = concatBytes(
      update.entries.map((entry) =>
        serializeReflogRewriteLineBytes(entry, ctx.hashConfig.hexLength),
      ),
    );
    await atomicWriteFile(ctx, reflogOf(update.name), content, () => refLocked(update.name));
  }

  /** `name`'s reflog bytes, or `undefined` when the file is absent. Refuses
   *  an over-cap file — the one preamble {@link readReflog} and {@link
   *  readReflogLenient} share, so the cap and the exists/stat probe are
   *  enforced exactly once regardless of which parse strictness the caller
   *  wants. */
  async function readReflogBytes(name: RefName): Promise<Uint8Array | undefined> {
    if (!hasLoosePath(name)) return undefined;
    const path = reflogOf(name);
    // One stat instead of an exists probe (itself a stat) + stat: absent is
    // the common miss, and a DIRECTORY at the path — the D/F shape a sibling
    // `<name>/x` log creates — reads as "no reflog", the same answer
    // `hasReflog` gives, never a raw EISDIR from the read below.
    let size: number;
    try {
      const stat = await ctx.fs.stat(path);
      if (!stat.isFile) return undefined;
      size = stat.size;
    } catch (err) {
      if (isFileNotFound(err)) return undefined;
      throw err;
    }
    if (size > MAX_REFLOG_BYTES) {
      throw invalidReflogEntry(`reflog file exceeds ${MAX_REFLOG_BYTES} bytes`);
    }
    return ctx.fs.read(path);
  }

  /** `name`'s reflog, oldest-first. `[]` when the file is absent. */
  async function readReflog(name: RefName): Promise<readonly ReflogEntry[]> {
    const bytes = await readReflogBytes(name);
    return bytes === undefined ? [] : parseReflogBytes(bytes, ctx.hashConfig.hexLength);
  }

  /**
   * `name`'s reflog, oldest-first, tolerating a malformed LINE — skipped,
   * never discarding the file's other valid entries the way {@link
   * readReflog}'s all-or-nothing parse does. Pinned against git 2.55.0:
   * `git gc --prune=now` keeps an object reachable only from a valid entry
   * that shares a reflog file with a garbage line. The `MAX_REFLOG_BYTES`
   * cap is still enforced by the shared {@link readReflogBytes} preamble and
   * is NOT tolerated here: an over-cap reflog that silently rooted nothing
   * would be the exact silent-data-loss shape leniency must not create, so
   * that fault still throws and aborts the caller's run. `[]` when the file
   * is absent, matching `readReflog`.
   */
  async function readReflogLenient(name: RefName): Promise<readonly ReflogEntry[]> {
    const bytes = await readReflogBytes(name);
    return bytes === undefined ? [] : parseReflogLenientBytes(bytes, ctx.hashConfig.hexLength);
  }

  /**
   * `rename(2)`s `from`'s reflog file onto `to`'s — byte-preserving, so a
   * malformed line moves verbatim without ever being parsed. When `from`
   * has none this is a pure no-op: whether `to`'s existing log survives is
   * the CALLER's question, not the move's — git keeps an orphan log (no
   * live ref underneath) and appends to it, while a forced rename over a
   * live ref drops the old log via its ref delete (measured, git 2.55.0).
   * The `hasReflog` probe (not a bare `exists`) keeps a directory at
   * `logs/<from>` — the D/F shape a sibling `<from>/x` log creates — from
   * being renamed wholesale.
   */
  async function moveReflog(from: RefName, to: RefName): Promise<void> {
    assertStorable([from, to]);
    if (!(await hasReflog(from))) return;
    await ctx.fs.rename(reflogOf(from), reflogOf(to));
  }

  /**
   * Reads `from`'s reflog bytes and writes them to `to`'s path, leaving
   * `from`'s own file in place — the same byte-preserving copy `moveReflog`
   * does, minus the deletion. `from` having no reflog is a pure no-op.
   */
  async function copyReflog(from: RefName, to: RefName): Promise<void> {
    assertStorable([from, to]);
    if (!(await hasReflog(from))) return;
    const bytes = await ctx.fs.read(reflogOf(from));
    await ctx.fs.write(reflogOf(to), bytes);
  }

  /** Whether `name` has a reflog FILE — never a directory. `ctx.fs.exists`
   *  alone answers "does something live at this path" and returns `true`
   *  for a directory too, which a name like `refs/heads/feature` collides
   *  with the moment a sibling `refs/heads/feature/x` also has a reflog
   *  (`logs/refs/heads/feature` is then a directory, not `feature`'s own
   *  file). Measured against git 2.55.0: `git reflog exists` requires a
   *  regular file (`S_ISREG`) and reports absent for that same directory
   *  shape. */
  async function hasReflog(name: RefName): Promise<boolean> {
    if (!hasLoosePath(name)) return false;
    const path = reflogOf(name);
    try {
      return (await ctx.fs.stat(path)).isFile;
    } catch (err) {
      if (isFileNotFound(err)) return false;
      throw err;
    }
  }

  /** Recursively walk one `logs/**` root, composing slash-joined ref names as it descends. */
  async function walkReflogDir(dir: string, prefix: string): Promise<ReadonlyArray<RefName>> {
    const entries = await ctx.fs.readdir(dir);
    const names: RefName[] = [];
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory) {
        for (const name of await walkReflogDir(`${dir}/${entry.name}`, rel)) {
          names.push(name);
        }
      } else {
        names.push(rel as RefName);
      }
    }
    return names;
  }

  /**
   * Every reflog under `logs/`, merged across the per-worktree and common
   * scopes and deduplicated — the two roots collapse into a single walk when
   * they are the same directory (a normal repo / the main worktree).
   */
  async function listReflogs(): Promise<readonly RefName[]> {
    const own = logsDir(ctx.layout.gitDir);
    const common = logsDir(commonGitDir(ctx));
    const roots = own === common ? [own] : [own, common];
    const names = new Set<RefName>();
    for (const root of roots) {
      if (!(await ctx.fs.exists(root))) continue;
      for (const name of await walkReflogDir(root, '')) {
        names.add(name);
      }
    }
    return [...names];
  }

  /** Writes `content` onto `name`, with its reflog entry's log path settled
   *  first: git writes every log before it renames any lockfile into place,
   *  so a log path it cannot set up refuses before the ref changes. */
  async function applyRefWrite(
    name: RefName,
    content: Uint8Array,
    reflog: ReflogAppend | undefined,
  ): Promise<void> {
    const { loose } = location(name);
    const write = await writeLooseRef(name, loose, content, () => prepareReflog(name, reflog));
    if (isHeadFile(loose)) invalidateHeadSlot(ctx);
    if (reflog === undefined || write === undefined) return;
    await commitRefUpdate(ctx, name, write, reflog.oldId, reflog.newId, reflog.message);
  }

  function prepareReflog(
    name: RefName,
    reflog: ReflogAppend | undefined,
  ): Promise<ReflogWrite | undefined> {
    if (reflog === undefined) return Promise.resolve(undefined);
    return prepareRefUpdate(ctx, name, { unconditional: reflog.unconditional === true });
  }

  async function applySet(update: Extract<RefUpdate, { kind: 'set' }>): Promise<void> {
    await checkExpected(update.name, update.expected);
    const content = encodeEscaped(serializeDirectRef(update.id));
    await applyRefWrite(update.name, content, update.reflog);
  }

  async function applySetSymbolic(
    update: Extract<RefUpdate, { kind: 'setSymbolic' }>,
  ): Promise<void> {
    await checkExpected(update.name, update.expected);
    const content = encodeEscaped(serializeSymbolicRef(update.target));
    await applyRefWrite(update.name, content, update.reflog);
  }

  const packedRefsLocked = (path: string): TsgitError =>
    new TsgitError({ code: 'RESOURCE_LOCKED', resource: 'ref', path });

  /** What sits at `path` — `absent` also when a component above it is a
   *  regular file. */
  async function pathKind(path: string): Promise<PathKind> {
    try {
      return (await ctx.fs.stat(path)).isDirectory ? 'directory' : 'file';
    } catch (err) {
      if (NOT_A_DIRECTORY_PATH_CODES.has(errorCodeOf(err))) return 'absent';
      throw err;
    }
  }

  async function isDirectoryPath(dir: string): Promise<boolean> {
    return (await pathKind(dir)) === 'directory';
  }

  /** The regular file sitting at `dir` or at the nearest existing path above
   *  it, searched while below `root`; `undefined` when that path is a
   *  directory (or nothing exists below `root`). */
  async function fileInTheWay(dir: string, root: string): Promise<string | undefined> {
    if (!dir.startsWith(`${root}/`)) return undefined;
    const kind = await pathKind(dir);
    if (kind === 'absent') return fileInTheWay(dirname(dir), root);
    return kind === 'file' ? dir : undefined;
  }

  /**
   * git's lock refuses a ref whose directory is blocked by a regular file —
   * `'refs/remotes/q' exists; cannot create 'refs/remotes/q/z'` — before
   * anything changes. tsgit refuses `NOT_A_DIRECTORY` naming that file, the
   * same data on every adapter, whatever each reports for a path under it.
   */
  async function assertNoFileInTheWay(name: RefName, loose: string): Promise<void> {
    const blocking = await fileInTheWay(dirname(loose), `${location(name).dir}/${REFS_DIR}`);
    if (blocking !== undefined) throw notADirectory(blocking);
  }

  /** `atomicWriteRef` onto `name`'s loose file `path`, with `prepareLog` run under
   *  the held lock between the lock's own refusals and the rename — git's
   *  lock-then-log-then-rename order. A lock that cannot be created for a
   *  path reason checks for a file in the way, so a normal write pays no
   *  extra `stat`. Answers whatever `prepareLog` decided, for the caller to
   *  commit once the ref is in place. */
  async function writeLooseRef(
    name: RefName,
    path: string,
    content: Uint8Array,
    prepareLog: () => Promise<ReflogWrite | undefined>,
  ): Promise<ReflogWrite | undefined> {
    await assertLockDirExists(path);
    let prepared: ReflogWrite | undefined;
    try {
      await atomicWriteRef(ctx, name, path, content, (rename) =>
        commitLooseRef(name, path, rename, async () => {
          prepared = await prepareLog();
        }),
      );
      return prepared;
    } catch (err) {
      // A lock that could not be created for a path reason — reported as the
      // adapter's own path refusal, or, where the platform gives the lock
      // creation no way to say why, as the lock refusal itself — is git's
      // `'X' exists; cannot create 'Y'` whenever a regular file sits at a
      // prefix. A genuine contention refusal falls straight back through.
      if (LOCK_PATH_REFUSAL_CODES.has(errorCodeOf(err))) {
        await assertNoFileInTheWay(name, path);
      }
      throw err;
    }
  }

  /** git creates no directory a trailing slash ends: `worktrees/<id>` with no
   *  name after it locks `<id>/.lock`, which only an existing admin dir holds;
   *  a regular file there or above it refuses the lock `ENOTDIR`, nothing there
   *  `ENOENT`. */
  async function assertLockDirExists(path: string): Promise<void> {
    if (!path.endsWith('/')) return;
    const refusal = await lockDirRefusal(path.slice(0, -1), `${path}${lockSuffix}`);
    if (refusal !== undefined) throw refusal;
  }

  async function lockDirRefusal(dir: string, lock: string): Promise<TsgitError | undefined> {
    try {
      return (await ctx.fs.stat(dir)).isDirectory ? undefined : notADirectory(lock);
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === NOT_A_DIRECTORY_CODE) return notADirectory(lock);
      if (code === 'FILE_NOT_FOUND') return fileNotFound(lock);
      throw err;
    }
  }

  /** Commits `name`'s held lock: refuses refs packed under it, then renames —
   *  a rename refused over a directory is retried once {@link clearDirectory}
   *  has removed it. */
  async function commitLooseRef(
    name: RefName,
    path: string,
    rename: () => Promise<void>,
    prepareLog: () => Promise<void>,
  ): Promise<void> {
    await refusePackedNameConflict(name);
    try {
      await prepareLog();
    } catch (err) {
      await refuseBlockedRefPathFirst(name, path, err);
    }
    try {
      await rename();
    } catch (err) {
      if (
        !RENAME_OVER_DIRECTORY_CODES.has(errorDataCode(err) ?? '') ||
        !(await isDirectoryPath(path))
      )
        throw err;
      await clearDirectory(name, path);
      await rename();
    }
  }

  /** git settles the ref path while it takes the lock and only then sets the
   *  log up, so a directory at the ref path reports ahead of a blocked log
   *  path. The probe is paid only when the log path already refused — a
   *  removable tree there lets `refusal` stand, as git's own order does. */
  async function refuseBlockedRefPathFirst(
    name: RefName,
    path: string,
    refusal: unknown,
  ): Promise<never> {
    if (await isDirectoryPath(path)) await clearDirectory(name, path);
    throw refusal;
  }

  /**
   * git's lock over a directory at an absent ref's loose path: a tree of
   * empty directories is removed; otherwise a ref under the name refuses
   * `FILE_EXISTS` ({@link refuseRefsUnder}) and anything else — a lock file,
   * a link that resolves nowhere — `DIRECTORY_NOT_EMPTY` naming the
   * directory, git's "non-empty directory blocking reference".
   */
  async function clearDirectory(name: RefName, path: string): Promise<void> {
    if (await removeEmptyDirectoryTree(ctx, path)) return;
    await refuseRefsUnder(name);
    throw directoryNotEmpty(path);
  }

  /** The byte-smallest loose ref inside `dir`, which must be a directory. */
  async function smallestLooseRefIn(dir: string, name: RefName): Promise<RefName | undefined> {
    const names = (await walkRefDir(dir, name)).filter((under) => isSafeRefName(under));
    return names.reduce<RefName | undefined>(smallerName, undefined);
  }

  /** The byte-smallest loose ref under `name`'s loose path, when a directory
   *  sits there. */
  async function smallestLooseRefUnder(name: RefName): Promise<RefName | undefined> {
    const dir = location(name).loose;
    if ((await pathKind(dir)) !== 'directory') return undefined;
    return smallestLooseRefIn(dir, name);
  }

  /**
   * git refuses to create a ref other refs sit under — `'refs/remotes/d/x'
   * exists; cannot create 'refs/remotes/d'` — once its lock is held and before
   * anything is written. tsgit refuses `FILE_EXISTS` naming the byte-smallest
   * such ref's loose path, loose or packed alike.
   */
  async function refuseRefsUnder(name: RefName): Promise<void> {
    const under = smallerName(
      await smallestPackedRefUnder(name),
      await smallestLooseRefUnder(name),
    );
    if (under !== undefined) throw fileExists(location(under).loose);
  }

  async function smallestPackedRefUnder(name: RefName): Promise<RefName | undefined> {
    return (await loadPackedRefs()).smallestUnder().get(name);
  }

  /**
   * git's availability check against the half no loose probe can answer: a
   * packed ref at a proper prefix of `name`, or packed under it. A regular
   * file at a prefix and a loose ref under the name surface through the lock
   * and the rename the directory refuses, so a write that meets neither pays
   * one `packed-refs` `stat` and two map lookups — never a read per prefix.
   *
   * git runs the check only for a ref its own read could not find, whatever
   * value the update requires — so an existing ref with a packed blocker
   * above or under it is written, not refused. That read is paid only once a
   * blocker is already known to be there.
   */
  async function refusePackedNameConflict(name: RefName): Promise<void> {
    if (!name.startsWith(`${REFS_DIR}/`)) return;
    const packed = await loadPackedRefs();
    const above = refNamePrefixes(name).find((prefix) => packed.byName().has(prefix));
    if (above === undefined && !packed.smallestUnder().has(name)) return;
    if (await refIsPresent(name)) return;
    if (above !== undefined) throw notADirectory(location(above).loose);
    await refuseRefsUnder(name);
  }

  /** Takes every target's `<loose>.lock`, in order, for `body`, creating the
   *  directory it lives in, as git does: a path the file system refuses is
   *  then known before `packed-refs` changes. A held lock refuses
   *  `REF_LOCKED { name }` before the packed-refs lock is ever attempted;
   *  every lock already taken is released on the way out. */
  async function withLooseRefLocks(
    targets: readonly DeleteTarget[],
    index: number,
    body: () => Promise<void>,
  ): Promise<void> {
    const target = targets[index];
    if (target === undefined) return body();
    await withLockFile(
      ctx,
      target.loose,
      () => refLocked(target.name),
      () => withLooseRefLocks(targets, index + 1, body),
    );
  }

  /**
   * git's `try_remove_empty_parents`: removes the now-empty directory `dir`
   * (KNOWN to be a directory — the port's `rm` also removes a file) and then
   * each empty ancestor, one removal attempt per level and no listing, never
   * reaching `root` itself or an immediate child of it (`refs/heads`,
   * `refs/remotes`, `logs/refs/heads`, …): git skips a refname's first two
   * components, so deleting the last branch leaves `refs/heads/` and
   * `logs/refs/heads/`, a two-component `refs/stash` leaves `logs/refs/`, but
   * deleting the last tracking ref under `refs/remotes/origin/` removes that
   * nested directory, loose file and log alike. Measured against git 2.55.0.
   */
  async function pruneEmptyParents(dir: string, root: string): Promise<void> {
    if (!isPrunableParent(dir, root)) return;
    if (!(await removeEmptyDirectory(ctx, dir))) return;
    await pruneEmptyParents(dirname(dir), root);
  }

  /** {@link pruneEmptyParents} for a `dir` not yet known to be a directory:
   *  one `stat` first, only when `dir` is prunable at all, so a file sitting
   *  where a parent directory would be (an orphan log) is never removed. */
  async function pruneEmptyParentsIfDirectory(dir: string, root: string): Promise<void> {
    if (!isPrunableParent(dir, root)) return;
    if (!(await isDirectoryPath(dir))) return;
    await pruneEmptyParents(dir, root);
  }

  /** Adopts `entries` — the text just renamed onto `packed-refs` — as the
   *  cached snapshot, keyed by one `stat` of the file now in place, instead
   *  of dropping the cache for the next reader to re-read and re-parse. */
  async function reseedPackedCache(entries: readonly PackedRefEntry[]): Promise<void> {
    const stat = await ctx.fs.stat(packedRefsPath(commonGitDir(ctx)));
    packedCache = { loaded: loadedPackedRefs(entries), mtimeKey: packedCacheKey(stat) };
  }

  /** Rewrites `packed-refs` without `names` — once, and only when the
   *  snapshot holds at least one of them: a loose-only delete leaves the file
   *  byte-unchanged and reads no more than its `stat`. */
  async function dropFromPackedRefs(
    packed: LoadedPackedRefs,
    names: ReadonlySet<RefName>,
    commitPacked: (content: Uint8Array) => Promise<void>,
  ): Promise<void> {
    if (!holdsAnyName(packed.byName(), names)) return;
    const rewrite = packedRefsWithout(packed.entries, names);
    await commitPacked(encodeEscaped(rewrite.content));
    await reseedPackedCache(rewrite.entries);
  }

  async function removeLooseAndLog(target: DeleteTarget, kind: PathKind): Promise<void> {
    if (kind === 'file') await ctx.fs.rm(target.loose);
    await removeReflogFile(target.name);
    if (isHeadFile(target.loose)) invalidateHeadSlot(ctx);
  }

  /** `target`'s loose leaf kind, after git's lock over an absent ref has
   *  cleared a directory at its path ({@link clearDirectory}); a packed ref
   *  reads past the directory, which stays. A name left absent is then
   *  checked for availability, as git checks every delete of a ref that is
   *  not there — `packed-refs` being the only store the walk above has not
   *  already answered for. */
  async function clearedLeafKind(
    target: DeleteTarget,
    packed: LoadedPackedRefs,
  ): Promise<PathKind> {
    const kind = await leafKind(target.loose);
    if (kind === 'file' || packed.byName().has(target.name)) return kind;
    if (kind === 'directory') await clearDirectory(target.name, target.loose);
    await refusePackedNameConflict(target.name);
    return 'absent';
  }

  /**
   * git's files-backend delete order: every lock's directory check, then
   * `packed-refs` rewritten (once for the whole run), then each loose file,
   * then its reflog. A crash between them leaves a loose file holding the
   * ref's current value, never an older packed value resurrected.
   */
  async function removeEverywhere(
    targets: readonly DeleteTarget[],
    commitPacked: (content: Uint8Array) => Promise<void>,
  ): Promise<void> {
    const packed = await loadPackedRefs();
    const cleared: Array<readonly [DeleteTarget, PathKind]> = [];
    for (const target of targets) cleared.push([target, await clearedLeafKind(target, packed)]);
    await dropFromPackedRefs(packed, new Set(targets.map((target) => target.name)), commitPacked);
    for (const [target, kind] of cleared) await removeLooseAndLog(target, kind);
  }

  /** A delete's target, refusing a file in the way before any lock. */
  async function deleteTargetFor(update: DeleteUpdate): Promise<DeleteTarget> {
    const { dir, loose } = location(update.name);
    const looseDirExists = await isDirectoryPath(dirname(loose));
    if (!looseDirExists) await assertNoFileInTheWay(update.name, loose);
    return { name: update.name, dir, loose, reflog: reflogOf(update.name), looseDirExists };
  }

  /** The refs tree's empty-parent pruning, each distinct parent once. */
  async function pruneLooseParents(targets: readonly DeleteTarget[]): Promise<void> {
    for (const [dir, root] of new Map(targets.map(refsTreeParent))) {
      await pruneEmptyParents(dir, root);
    }
  }

  /** Both trees' empty-parent pruning for the names nested under `refs/` — a
   *  bare pseudo-ref like `HEAD` has no such directory. The logs tree is
   *  pruned whether or not a ref had a log, as git's own unlink-then-prune
   *  treats an absent log. */
  async function pruneDeletedParents(targets: readonly DeleteTarget[]): Promise<void> {
    // Stryker disable next-line StringLiteral: equivalent — a bare pseudo-ref admitted by an empty prefix sits directly in the git dir, whose parent is never below either prune root, so both climbs return before touching anything.
    const nested = targets.filter((target) => target.name.startsWith(`${REFS_DIR}/`));
    await pruneLooseParents(nested);
    for (const [dir, root] of new Map(nested.map(logsTreeParent))) {
      await pruneEmptyParentsIfDirectory(dir, root);
    }
  }

  /**
   * Deletes a run of refs as ONE git files-backend transaction: every
   * compare-and-swap is checked first, then each loose ref is locked and
   * `packed-refs` is locked once, the names are dropped from `packed-refs` in
   * one rewrite, and each loose file and log is removed. A refused lock leaves
   * no directory it created. Every lock is taken even for an absent ref — the delete's no-op
   * is proven by nothing changing, not by a refusal. Empty-parent pruning
   * runs AFTER the locks are released — a lock file lives in the directory
   * being pruned — matching git's unlock-then-`try_remove_empty_parents`.
   */
  async function applyDeletes(updates: readonly DeleteUpdate[]): Promise<void> {
    for (const update of updates) await checkExpected(update.name, update.expected);
    const targets = await boundedMapFor(ctx, 'ioBound', updates, deleteTargetFor);
    try {
      await withLooseRefLocks(targets, 0, () =>
        withLockFile(ctx, packedRefsPath(commonGitDir(ctx)), packedRefsLocked, (commit) =>
          removeEverywhere(targets, commit),
        ),
      );
    } catch (err) {
      await pruneLooseParents(targets.filter((target) => !target.looseDirExists));
      throw err;
    }
    await pruneDeletedParents(targets);
  }

  async function applyOne(update: Exclude<OrdinaryUpdate, DeleteUpdate>): Promise<void> {
    switch (update.kind) {
      case 'set':
        return applySet(update);
      case 'setSymbolic':
        return applySetSymbolic(update);
      case 'reflogOnly':
        return applyReflog(update.name, update.reflog);
      case 'reflogReplace':
        return applyReflogReplace(update);
    }
  }

  /** Whether `name` exists at all — the question git's own read answers, a
   *  regular file in the path or a directory at it reading as no ref. */
  async function refIsPresent(name: RefName): Promise<boolean> {
    return (await resolveDirect(name)).kind !== 'missing';
  }

  /** What sits at `name`'s loose path — `absent` for a name that has none. */
  async function loosePathKind(name: RefName): Promise<PathKind> {
    return hasLoosePath(name) ? pathKind(location(name).loose) : 'absent';
  }

  async function looseFileAt(name: RefName): Promise<boolean> {
    return (await loosePathKind(name)) === 'file';
  }

  /**
   * One prepare pass's own state: the names the run has already taken, and the
   * facts it has already read about a name. A run under a single namespace asks
   * the same questions of the same handful of prefixes at every update, and the
   * pass writes nothing — git's lock clearing runs in the loop that FOLLOWS it
   * — so a fact read once stands for the whole pass. Both die with the pass.
   */
  interface PreparePass {
    readonly taken: TakenNameIndex;
    readonly isPresent: (name: RefName) => Promise<boolean>;
    readonly hasLooseFile: (name: RefName) => Promise<boolean>;
  }

  const recalled = <V>(
    memo: Map<RefName, Promise<V>>,
    name: RefName,
    read: () => Promise<V>,
  ): Promise<V> => {
    const pending = memo.get(name) ?? read();
    memo.set(name, pending);
    return pending;
  };

  const newPreparePass = (): PreparePass => {
    const present = new Map<RefName, Promise<boolean>>();
    const looseFile = new Map<RefName, Promise<boolean>>();
    return {
      taken: takenNameIndex(),
      isPresent: (name) => recalled(present, name, () => refIsPresent(name)),
      hasLooseFile: (name) => recalled(looseFile, name, () => looseFileAt(name)),
    };
  };

  async function existingNames(
    names: readonly RefName[],
    pass: PreparePass,
  ): Promise<ReadonlySet<RefName>> {
    const existing = new Set<RefName>();
    for (const name of names) if (await pass.isPresent(name)) existing.add(name);
    return existing;
  }

  async function hasLooseFileAt(names: readonly RefName[], pass: PreparePass): Promise<boolean> {
    for (const name of names) {
      if (await pass.hasLooseFile(name)) return true;
    }
    return false;
  }

  /** git takes a lock before it checks a name when that lock meets a regular
   *  file at a prefix, or a directory at the path: refs under the name, or
   *  the lock of an earlier update under it. */
  async function nameCheckFor(name: RefName, pass: PreparePass): Promise<NameCheck> {
    const prefixes = refNamePrefixes(name);
    // One `pathKind` answers both questions the lock would ask at this path.
    const { loose } = location(name);
    const looseDirectory = (await loosePathKind(name)) === 'directory';
    const looseUnder = looseDirectory ? await smallestLooseRefIn(loose, name) : undefined;
    const smallestExistingUnder = smallerName(await smallestPackedRefUnder(name), looseUnder);
    const checkedUnderLock =
      looseUnder !== undefined ||
      pass.taken.holdsUnder(name) ||
      (await hasLooseFileAt(prefixes, pass));
    const facts = { existingPrefixes: await existingNames(prefixes, pass), smallestExistingUnder };
    return { name, facts, checkedUnderLock, looseDirectory };
  }

  async function absentNameChecks(updates: readonly RefUpdate[]): Promise<readonly NameCheck[]> {
    const pass = newPreparePass();
    const checks: NameCheck[] = [];
    for (const update of updates) {
      if (isCheckedWhenAbsent(update) && !(await pass.isPresent(update.name))) {
        checks.push(await nameCheckFor(update.name, pass));
      }
      if (isRefChanging(update)) pass.taken.take(update.name);
    }
    return checks;
  }

  const keyedByName = (check: NameCheck): readonly [RefName, NameCheck] => [check.name, check];

  /** The value `update` requires the ref to hold, when it requires one — a
   *  log-only update never does. */
  const expectedOf = (update: RefUpdate): ObjectId | 'absent' | undefined =>
    isRefChanging(update) ? update.expected : undefined;

  const refuseFirstConflict = (
    checks: readonly NameCheck[],
    transaction: TransactionNames,
  ): void => {
    for (const check of checks) {
      const conflict = firstRefNameConflict(check.name, check.facts, transaction);
      if (conflict !== undefined) throw refNameConflictRefusal(ctx, conflict);
    }
  };

  /**
   * git's prepare loop: each update in order contributes the refusals its own
   * lock would raise — a name git checks while taking that lock, then its
   * compare-and-swap — and only once every lock is held does the batch
   * availability check run over the remaining names, still in update order.
   * Every refusal a run carries therefore lands before the run writes any of
   * its updates, which is what makes the run all-or-nothing the way git's
   * transaction is: no ref of a run that refuses is ever left behind.
   *
   * Cost: the fact-gathering reads, plus one re-read per update carrying a
   * required value — skipped entirely by a lone update, which has nothing to
   * be atomic with and raises the same refusals at its own turn.
   */
  async function assertTransactionPrepares(updates: readonly OrdinaryUpdate[]): Promise<void> {
    if (updates.length < MIN_TRANSACTION_SIZE) return;
    assertNoRunRepeatsAName(updates);
    const transaction = prefixRelatedTransactionNames(updates) ?? NO_TRANSACTION_NAMES;
    const checks = await absentNameChecks(updates);
    const byUpdateName = new Map(checks.map(keyedByName));
    for (const update of updates) {
      await raiseLockRefusals(byUpdateName.get(update.name), transaction);
      await checkExpected(update.name, expectedOf(update));
    }
    refuseFirstConflict(
      checks.filter((check) => !check.checkedUnderLock),
      transaction,
    );
  }

  /** Everything git's lock over one absent name raises at that name's turn:
   *  the availability check it runs while the lock meets a regular file at a
   *  prefix or a ref under the name, then the directory at the path it
   *  clears — removing a tree of empty directories, as git's own lock does
   *  even when a later update goes on to refuse — or refuses over. */
  async function raiseLockRefusals(
    check: NameCheck | undefined,
    transaction: TransactionNames,
  ): Promise<void> {
    if (check === undefined) return;
    if (check.checkedUnderLock) refuseFirstConflict([check], transaction);
    if (!check.looseDirectory) return;
    await clearDirectory(check.name, location(check.name).loose);
  }

  /** Merges `imports` into `packed-refs` in one rewrite, with no log: a clone's refs whose name
   *  has no path, as git's clone writes every ref it fetched. */
  async function importPacked(imports: readonly ImportUpdate[]): Promise<void> {
    if (imports.length === 0) return;
    const added = await boundedMapFor(ctx, 'ioBound', imports, ({ name, id }) =>
      buildPackedEntry({ name, value: { kind: 'direct', id } }),
    );
    const names = new Set(imports.map(({ name }) => name));
    await withLockFile(ctx, packedRefsPath(commonGitDir(ctx)), packedRefsLocked, async (commit) => {
      const kept = (await loadPackedRefs()).entries.filter(({ name }) => !names.has(name));
      const entries = [...kept, ...added];
      await commit(encodeEscaped(serializePackedRefs({ entries, peeling: 'fully', sorted: true })));
    });
    packedCache = undefined;
  }

  /** Applies `updates` in order, each consecutive run of deletes as one
   *  transaction ({@link applyDeletes}), once every refusal git's own prepare
   *  would raise has been given its turn. Imports that only `packed-refs` can
   *  hold go first, so a held lock leaves no loose ref. */
  async function applyRefUpdates(updates: readonly RefUpdate[]): Promise<void> {
    const others = updates.filter((update) => !isPackedImport(update)).map(asOrdinary);
    assertStorable(others.map(({ name }) => name));
    await assertTransactionPrepares(updates.map(asOrdinary));
    await importPacked(updates.filter(isPackedImport));
    for (const run of toUpdateRuns(others)) {
      await (run.kind === 'deletes' ? applyDeletes(run.updates) : applyOne(run.update));
    }
  }

  /** git's pruning delete of each packed loose ref climbs its emptied
   *  parents in the refs tree only — the logs stay — here once per distinct
   *  parent, sequentially: a removal succeeds only on an empty directory, so
   *  the order changes nothing but the attempts. */
  async function prunePackedLooseParents(names: readonly RefName[]): Promise<void> {
    const parents = new Map(
      names.map((name) => {
        const { dir, loose } = location(name);
        return [dirname(loose), `${dir}/${REFS_DIR}`];
      }),
    );
    for (const [dir, root] of parents) await pruneEmptyParents(dir, root);
  }

  /** Every packable ref — direct-kind (never symbolic, matching git's own
   *  `--all` exclusion), and never a per-worktree name (`HEAD`, `refs/bisect/`,
   *  …): `packed-refs` is a common-dir-only file, and git never packs a
   *  symbolic or per-worktree ref regardless of `--all`. */
  async function packableEntries(): Promise<readonly RefEntry[]> {
    const entries = await listRefs();
    return entries.filter(
      (entry) => entry.value.kind === 'direct' && !isPerWorktreeRef(entry.name),
    );
  }

  /** The object an annotated tag names, read only once the type probe above
   *  has already answered `tag` for this id — so the refusal states an
   *  invariant the object store would have to contradict itself to reach. */
  async function tagTargetOf(id: ObjectId): Promise<ObjectId> {
    const object = await readObject(ctx, id);
    if (object.type !== 'tag') throw unexpectedObjectType('tag', object.type, id);
    return object.data.object;
  }

  /**
   * Follows a tag chain to its first non-tag object — the peeled OID a
   * packed-refs entry for an annotated tag carries on its own `^` line.
   *
   * git's `peel_object` shape: ask `oid_object_info` for the TYPE first, which
   * a packed base entry answers straight from its pack header with no inflate
   * at all, and read the object's bytes only once that answer is `tag`. Nearly
   * every packable ref names a commit and peels to itself, so `pack-refs --all`
   * stops paying a pack lookup, delta-chain resolution and inflate per ref.
   */
  async function peelToNonTag(id: ObjectId): Promise<ObjectId> {
    let current = id;
    const seen = new Set<ObjectId>([id]);
    while ((await readObjectMetadata(ctx, current)).type === 'tag') {
      current = await tagTargetOf(current);
      if (seen.has(current)) throw refChainTooDeep(seen.size, []);
      seen.add(current);
    }
    return current;
  }

  async function buildPackedEntry(entry: RefEntry): Promise<PackedRefEntry> {
    // `packableEntries` already narrowed to the `'direct'` arm.
    const { id } = entry.value as Extract<ResolveDirectResult, { kind: 'direct' }>;
    const peeled = await peelToNonTag(id);
    return peeled === id ? { name: entry.name, id } : { name: entry.name, id, peeled };
  }

  /** Every packable ref whose loose file still duplicates the packed value,
   *  carrying the leaf kind its single `lstat` already answered. */
  async function looseDuplicates(
    packable: readonly RefEntry[],
  ): Promise<readonly LooseDuplicate[]> {
    // Pooled through the same `ioBound` bucket `buildPackedEntry` uses — each
    // probe is an independent read, and `boundedMapFor`'s input-order result
    // keeps the duplicates in packable (ascending name) order.
    const located = packable
      .filter((entry) => hasLoosePath(entry.name))
      .map((entry) => ({ entry, loose: location(entry.name).loose }));
    const kinds = await boundedMapFor(ctx, 'ioBound', located, ({ loose }) => looseLeafKind(loose));
    return located.flatMap(({ entry, loose }, index) => {
      const kind = kinds[index];
      if (kind !== 'file' && kind !== 'link') return [];
      // `packableEntries` already narrowed to the `'direct'` arm.
      const { id } = entry.value as Extract<ResolveDirectResult, { kind: 'direct' }>;
      return [{ name: entry.name, loose, id, kind }];
    });
  }

  /** git's pruning delete re-reads the ref under `REF_NO_DEREF` and refuses
   *  unless it still holds the value `packed-refs` now carries. Only a
   *  read-through link can stop holding it mid-run, when the file it names was
   *  pruned first. */
  async function stillHoldsPackedValue(duplicate: LooseDuplicate): Promise<boolean> {
    const current = await resolveDirect(duplicate.name);
    return current.kind === 'direct' && current.id === duplicate.id;
  }

  /**
   * The loose files git's pruning actually removes. git commits one pruning
   * delete per ref in DESCENDING name order, so a read-through symbolic link
   * whose target an earlier delete already removed no longer resolves: git
   * reports an error, keeps the link, and still exits 0. Only a link can reach
   * that state, so a repository without one keeps the order-free pooled
   * removal — where a mid-way failure leaves an arbitrary subset pruned rather
   * than a prefix, safe because `packed-refs` is already written and any
   * surviving loose duplicate holds the same value it does.
   */
  async function prunePackedDuplicates(
    duplicates: readonly LooseDuplicate[],
  ): Promise<readonly RefName[]> {
    if (!duplicates.some((duplicate) => duplicate.kind === 'link')) {
      await boundedMapFor(ctx, 'ioBound', duplicates, (duplicate) => ctx.fs.rm(duplicate.loose));
      return duplicates.map((duplicate) => duplicate.name);
    }
    const removed: RefName[] = [];
    for (const duplicate of [...duplicates].sort(byDescendingName)) {
      if (duplicate.kind === 'link' && !(await stillHoldsPackedValue(duplicate))) continue;
      await ctx.fs.rm(duplicate.loose);
      removed.push(duplicate.name);
    }
    return removed;
  }

  /**
   * git's `pack-refs --all`: every packable ref is rewritten into
   * `packed-refs` (traits `peeled fully-peeled sorted`, matching git's own
   * unconditional header regardless of whether any entry needs peeling),
   * and every loose file that duplicated a now-packed ref is removed.
   * Nothing to pack (an empty repository) writes nothing — `packed-refs`'s
   * OWN absence already reads back as zero entries, so an empty repo is
   * left byte-for-byte unchanged rather than gaining a header-only file.
   */
  async function packRefs(): Promise<PackRefsOutcome> {
    const packable = await packableEntries();
    if (packable.length === 0) {
      return { packedRefCount: 0, prunedLooseRefCount: 0, removedOrphanCount: 0 };
    }
    const duplicates = await looseDuplicates(packable);
    const entries = await boundedMapFor(ctx, 'ioBound', packable, buildPackedEntry);
    const content = serializePackedRefs({ entries, peeling: 'fully', sorted: true });
    await ctx.fs.write(packedRefsPath(commonGitDir(ctx)), encodeEscaped(content));
    packedCache = undefined;
    const pruned = await prunePackedDuplicates(duplicates);
    await prunePackedLooseParents(pruned);
    return {
      packedRefCount: packable.length,
      prunedLooseRefCount: pruned.length,
      removedOrphanCount: 0,
    };
  }

  return {
    resolveDirect,
    resolveListed,
    applyRefUpdates,
    listRefs,
    listRefNames,
    verifyIntegrity,
    readReflog,
    readReflogLenient,
    moveReflog,
    copyReflog,
    hasReflog,
    listReflogs,
    packRefs,
    assertStorable,
  };
}
