/**
 * Primitive option shapes, walker value types, and shared constants.
 * Defined in one location to avoid circular imports between primitive modules.
 */
import type { RenameDetectOptions, TreeDiff } from '../../domain/diff/index.js';
import type {
  AuthorIdentity,
  ExtraHeader,
  FileMode,
  FilePath,
  GitObject,
  ObjectContent,
  ObjectId,
  ObjectType,
  RefName,
  Tree,
} from '../../domain/objects/index.js';
import type { PathHasher } from '../../domain/storage/pack-name-hash.js';
import type { FileStat } from '../../ports/file-system.js';

// git's SYMREF_MAXDEPTH (5) bounds the refs one read resolve READS, the
// terminal included: four symbolic hops resolve, a fifth refuses.
/** Max symbolic-ref dereferences resolveRef will follow. */
export const MAX_SYMBOLIC_REF_DEPTH = 4;

/** Max seeds walkCommits.from can contain. */
export const MAX_WALK_SEEDS = 1024;

/** Hard cap on walkCommits' pending queue size to prevent unbounded heap growth. */
export const MAX_WALK_QUEUE_SIZE = MAX_WALK_SEEDS * 64;

/** Max `.git/index` file size readIndex will accept. */
export const MAX_INDEX_BYTES = 256 * 1024 * 1024;

/** Max commit message byte length createCommit will accept. */
export const MAX_COMMIT_MESSAGE_BYTES = 16 * 1024 * 1024;

/**
 * Per-file size cap enforced by `add --all` before reading working-tree
 * bytes into memory. Mirrors `MAX_CONFLICT_OUTPUT_BYTES` (256 MiB) so the
 * write-side memory ceiling matches the read-side ceiling.
 * See `R-032`.
 */
export const MAX_WORKING_TREE_BLOB_BYTES = 256 * 1024 * 1024;

/**
 * Per-file cap on `.gitignore`, `.git/info/exclude`, and the global
 * excludesFile. 1 MiB leaves a 20× margin over real-world max-size
 * gitignore corpora. See `R-036`.
 */
export const MAX_GITIGNORE_BYTES = 1 * 1024 * 1024;

/**
 * Per-file cap on `.gitattributes`, `.git/info/attributes`, and the global
 * attributesFile. 1 MiB matches the `.gitignore` cap — both are small text
 * files in practice; the guard only stops a pathological input.
 */
export const MAX_GITATTRIBUTES_BYTES = 1 * 1024 * 1024;

/**
 * Per-file cap on a single `.git/logs/<ref>` reflog file. 16 MiB is generous
 * — `reflog expire` is the size-management story; this guard only stops an
 * adversarial or corrupt log from being buffered unbounded into memory.
 */
export const MAX_REFLOG_BYTES = 16 * 1024 * 1024;

export interface ReadObjectOptions {
  readonly verifyHash?: boolean;
  /**
   * Reject objects whose serialised payload exceeds this byte count, before
   * inflating the full content into memory. Counts the raw object content
   * (post-inflate, pre-loose-header). When unset, no cap applies.
   *
   * Used by `merge`'s content merger to bound peak memory when an adversarial
   * remote ships pathologically large blobs. See `docs/design/phase-13-8-
   * bounded-object-reads.md`.
   */
  readonly maxBytes?: number;
}

/**
 * The pre-parse product of an object read: the header's declared type plus
 * the raw content bytes, before any `parseBlobContent`/`parseTreeContent`/…
 * decode. Public — bound on `repo.primitives` and re-exported from the
 * primitives barrel (see `readRawObject`) — an alias of `ObjectContent`
 * rather than a distinct shape, since a read now produces exactly that.
 *
 * `content` may alias the object cache (`ctx.deltaCache` or a loose-read
 * buffer) — treat it as immutable and copy before mutating. A caller that
 * genuinely needs the header-prefixed loose-format buffer synthesises it
 * explicitly: `serializeHeader(raw.type, raw.content.length)` followed by
 * `raw.content`, never carried as a field on this type.
 */
export type RawObject = ObjectContent;

export interface ResolveRefOptions {
  readonly peel?: boolean;
  readonly maxSymbolicDepth?: number;
  readonly maxPeelDepth?: number;
}

/**
 * `updateRef` option shapes. A write requires a `reflogMessage` — git's
 * builtins always supply a reason string; the type checker forces every
 * present and future ref write to state why the ref moved. A delete's own
 * reflog file is dropped, but the ref `HEAD` names (directly or through a
 * walked symbolic ref) still gains a coupled `logs/HEAD` entry on every
 * delete path, so a delete carries an OPTIONAL message for that entry —
 * empty when omitted, matching a bare `git update-ref -d` with no `-m`.
 * `noDeref` mirrors git's `--no-deref`: act on `name` itself even when it is
 * a symbolic ref, instead of walking through it to its terminal.
 */
export type UpdateRefOptions =
  | {
      readonly delete?: false;
      readonly expected?: ObjectId | 'absent';
      readonly reflogMessage: string;
      readonly noDeref?: boolean;
    }
  | {
      readonly delete: true;
      readonly expected?: ObjectId | 'absent';
      readonly reflogMessage?: string;
      readonly noDeref?: boolean;
    };

export interface WalkCommitsOptions {
  readonly from: ReadonlyArray<ObjectId>;
  /**
   * Boundary commits: neither they nor their ancestors are yielded. A
   * `ReadonlySet` is read by reference, never copied — a caller that mutates
   * it before iteration starts changes the walk; an array is copied into a
   * set once.
   */
  readonly until?: ReadonlyArray<ObjectId> | ReadonlySet<ObjectId>;
  /**
   * `'breadth-first'` (default) yields each commit after the commit that first
   * reached it, parents in order — a queue. `'topo-order'` is git's
   * `rev-list --topo-order`: every commit is read before the first is yielded,
   * a commit comes after all its children and each line of history is yielded
   * whole. `'first-parent'` follows only first parents. `'topo'` is the former
   * name of `'breadth-first'`, kept for compatibility.
   */
  readonly order?: 'breadth-first' | 'topo' | 'topo-order' | 'first-parent';
  readonly ignoreMissing?: boolean;
  readonly verifyHash?: boolean;
  /**
   * Commits whose parents must NOT be enqueued (shallow boundaries). Omitted
   * ⇒ the repository's `.git/shallow` set is loaded automatically; supplied
   * (including an explicit empty `Set`) ⇒ the caller's set governs which
   * commits are masked. The commit-graph presence gate is independent of
   * this option: an existing `.git/shallow` file still disables graph
   * consultation (one probe per `Context`) whatever set is passed. The
   * commit itself is still yielded — only its parents are skipped. Callers
   * that want to also skip the boundary commit pass it in `until`. A shallow
   * set is trusted repository state, so reachability answers a walk produces
   * are relative to it.
   */
  readonly shallow?: ReadonlySet<ObjectId>;
}

/**
 * Options for `walkCommitsByDate` — the all-parents, commit-date-ordered history
 * walk (newest committer-date first, equal dates in enqueue order). Mirrors the
 * boundary/missing/hash knobs of {@link WalkCommitsOptions} but carries no
 * `order`: the date order is the primitive's identity.
 */
export interface WalkCommitsByDateOptions {
  readonly from: ReadonlyArray<ObjectId>;
  /**
   * Boundary commits: neither they nor their ancestors are yielded. A
   * `ReadonlySet` is read by reference, never copied — a caller that mutates
   * it before iteration starts changes the walk; an array is copied into a
   * set once.
   */
  readonly until?: ReadonlyArray<ObjectId> | ReadonlySet<ObjectId>;
  /**
   * Commits whose parents must NOT be walked (shallow boundaries). Omitted ⇒
   * the repository's `.git/shallow` set is loaded automatically; supplied
   * (including an explicit empty `Set`) ⇒ the caller's set governs which
   * commits are masked. The commit-graph presence gate is independent of
   * this option: an existing `.git/shallow` file still disables graph
   * consultation whatever set is passed. The commit itself is still yielded —
   * only its parents are skipped. A shallow set is trusted repository state,
   * so reachability answers a walk produces are relative to it.
   */
  readonly shallow?: ReadonlySet<ObjectId>;
  readonly ignoreMissing?: boolean;
  readonly verifyHash?: boolean;
}

/** Maximum `have` lines a single-round fetch will send. */
export const MAX_HAVES = 256;

/** Hard cap on objects enumerated for a single push. design */
export const MAX_PUSH_OBJECTS = 1_000_000;

export interface WalkTreeEntry {
  readonly path: FilePath;
  readonly id: ObjectId;
  readonly mode: FileMode;
  /** Present exactly when `WalkTreeOptions.pathHasher` was supplied. */
  readonly nameHash?: number;
  /**
   * The entry's full path as bytes: every ancestor's `nameBytes` and the
   * entry's own, joined by `0x2f`, no leading or trailing separator. A
   * fresh `Uint8Array` per entry, owned by the consumer — same ownership
   * rule as `TreeEntry.nameBytes`. Present exactly when
   * `WalkTreeOptions.pathBytes` was supplied.
   */
  readonly pathBytes?: Uint8Array;
}

export interface WalkTreeOptions {
  readonly recursive?: boolean;
  /**
   * Cap on recursion depth. Defaults to `core.maxTreeDepth`, read from the
   * repository-local config (default 2048, honoured unclamped) — never from
   * `~/.gitconfig` or any other scope, which tsgit does not read for this key.
   */
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  /**
   * When supplied, each yielded entry carries a `nameHash` folded over its
   * own name bytes and the frame's inherited path state — no full path is
   * ever materialised for the fold. Omitted ⇒ no `nameHash` field, no cost.
   */
  readonly pathHasher?: PathHasher;
  /**
   * When true, each yielded entry carries `pathBytes` — its full path as
   * raw bytes, joined from ancestors' `nameBytes`. `path` stays the decoded
   * display view; the two agree only for names that decode losslessly.
   * Default `false`, no cost.
   */
  readonly pathBytes?: boolean;
  /**
   * Prune: when it returns `true` for a directory entry's id, that entry is
   * still yielded but its subtree is not entered. Evaluated once per directory
   * entry, after the recursion check and BEFORE the entry is yielded — a
   * consumer that reacts to the yield cannot influence the verdict. Never
   * called for a blob or a gitlink entry. Absent, the walk is unchanged.
   */
  readonly skipTree?: (id: ObjectId) => boolean;
  /**
   * When true, a directory entry naming an object stored as anything but a
   * tree refuses with `UNEXPECTED_OBJECT_TYPE` once the walk reads it to
   * descend, as git's tree walk does. Default `false`: the entry is yielded
   * and its descent skipped.
   */
  readonly strictSubtrees?: boolean;
}

export interface WalkWorkingTreeEntry {
  readonly path: FilePath;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  /** Lazily fetched, memoised per entry. Consumers that only need the path never pay it. */
  readonly stat: () => Promise<FileStat>;
}

/**
 * `exactPath` comes only with an entry whose name is not UTF-8: `path` holds U+FFFD for such a
 * byte, `exactPath` its escape.
 */
export type WalkIgnorePredicate = (
  path: FilePath,
  isDirectory: boolean,
  exactPath?: FilePath,
) => boolean | Promise<boolean>;

export interface WalkWorkingTreeOptions {
  /**
   * Cap on recursion depth. Defaults to `core.maxTreeDepth`, read from the
   * repository-local config (default 2048, honoured unclamped) — never from
   * `~/.gitconfig` or any other scope, which tsgit does not read for this key.
   */
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  /**
   * predicate. Invoked on every directory BEFORE descent
   * (returning `true` prunes the entire subtree, skipping its `lstat`
   * cost) and on every leaf BEFORE yielding (returning `true` drops
   * the leaf). May be sync or async.
   */
  readonly ignore?: WalkIgnorePredicate;
  /**
   * Asked about each directory below the root whose entries hold a .git entry of any
   * kind (directory, file or symlink), once `ignore` has kept the directory. `true` yields
   * the directory as one leaf (`isDirectory: true`, counted against `maxEntries`) and walks
   * nothing beneath it; `false` walks into it, .git still skipped. Unset, a directory
   * holding a .git directory or regular file yields nothing, as before.
   */
  readonly isNestedRepository?: (directory: FilePath) => boolean | Promise<boolean>;
}

export interface CreateCommitInput {
  readonly tree: ObjectId;
  readonly parents: ReadonlyArray<ObjectId>;
  readonly author: AuthorIdentity;
  readonly committer: AuthorIdentity;
  readonly message: string;
  readonly gpgSignature?: string;
  readonly extraHeaders?: ReadonlyArray<ExtraHeader>;
}

export interface CreateTagInput {
  readonly object: ObjectId;
  readonly objectType: ObjectType;
  readonly tagName: string;
  readonly tagger: AuthorIdentity;
  readonly message: string;
  readonly gpgSignature?: string;
  readonly extraHeaders?: ReadonlyArray<ExtraHeader>;
}

export type DiffTreesInput = Tree | ObjectId | undefined;

export interface DiffTreesOptions {
  readonly detectRenames?: boolean;
  readonly renameOptions?: RenameDetectOptions;
  /**
   * Recurse into sub-directories, surfacing nested blobs as full-path changes
   * (git's recursive diff) instead of one change per top-level sub-tree. Both
   * sides are flattened to full-path blob entries before classification.
   */
  readonly recursive?: boolean;
  /**
   * Attach per-file line counts (`added` / `deleted` / `binary`) to every change
   * — the data half of git's `--numstat`. Off by default: the tree-level diff
   * reads no blob contents; `withStat` opts into the line-level pass (blob loads +
   * line diff), so the result is a `StatTreeDiff`. Implies a recursive diff — git's
   * `--numstat` recurses before rename detection, so pairing always runs on leaves.
   */
  readonly withStat?: boolean;
  /**
   * Whitespace normalization mode applied to line equality during diff. Mirrors
   * git's `-w` (`'all'`), `-b` (`'change'`), and `--ignore-space-at-eol`
   * (`'at-eol'`). Absent means exact byte comparison.
   */
  readonly ignoreWhitespace?: 'all' | 'change' | 'at-eol';
  /**
   * When true, a trailing CR immediately before the line terminator is ignored
   * during line comparison. Mirrors git's `--ignore-cr-at-eol`.
   */
  readonly ignoreCrAtEol?: boolean;
  /**
   * When true, change groups consisting solely of blank lines are omitted from
   * line counts and treated as no-change for the drop pass. Mirrors git's
   * `--ignore-blank-lines`.
   */
  readonly ignoreBlankLines?: boolean;
}

/**
 * Per-file cap on a single `.gitmodules` blob. 1 MiB matches the
 * `MAX_GITIGNORE_BYTES` budget: real `.gitmodules` files are KB-scale even in
 * very large superprojects, so a 1 MiB ceiling is a generous DoS guard
 * applied before inflate.
 */
export const MAX_GITMODULES_BYTES = 1 * 1024 * 1024;

/**
 * Recursion backstop for `walkSubmodules` — the cycle guard (visited gitdir
 * set) handles the genuine-cycle case; this cap stops a pathologically deep
 * but acyclic nest from running away.
 */
export const MAX_SUBMODULE_DEPTH = 100;

/** One submodule surfaced by `walkSubmodules`: a gitlink joined with its `.gitmodules` row. */
export interface SubmoduleEntry {
  /**
   * The `[submodule "<name>"]` subsection name in the `.gitmodules` of the
   * tree that contains this gitlink. Falls back to `path` when no row matches
   * the gitlink (a gitlink committed without a corresponding config entry).
   */
  readonly name: string;
  /** Slash-joined path from the *superproject* root to the gitlink. */
  readonly path: FilePath;
  /** `submodule.<name>.url` — absent when no `.gitmodules` row matched. */
  readonly url?: string;
  /** `submodule.<name>.branch` — absent when the key is unset. */
  readonly branch?: string;
  /** The commit object id the gitlink pins (the tree entry's id). */
  readonly commit: ObjectId;
  /** Recursion depth; 0 for a direct submodule of the superproject. */
  readonly depth: number;
  /** Path of the containing submodule; absent for `depth === 0` entries. */
  readonly parent?: FilePath;
}

/**
 * Optional knobs for the `catFileBatch` primitive — currently a single
 * `maxBytes` cap forwarded to each per-id `readObject` call so a long
 * batch over untrusted ids cannot exhaust the heap. Defaults to no cap.
 */
export interface CatFileBatchOptions {
  /**
   * Per-object byte cap. Rejected pre-inflate; same semantics as
   * `ReadObjectOptions.maxBytes`. When unset, no cap applies (parity
   * with `readObject`).
   */
  readonly maxBytes?: number;
}

/**
 * One entry yielded by `catFileBatch` — a discriminated union so that a
 * single bad id never aborts the stream. `ok: true` carries the parsed
 * object plus its canonical payload size (matches the `<size>` field of
 * `git cat-file --batch`'s header). `ok: false` is shaped to extend later:
 * `reason` is a literal union so a future variant is an additive change.
 */
export type CatFileBatchEntry =
  | {
      readonly ok: true;
      readonly id: ObjectId;
      readonly type: GitObject['type'];
      readonly size: number;
      readonly object: GitObject;
    }
  | {
      readonly ok: false;
      readonly id: ObjectId;
      readonly reason: 'missing';
    };

export interface WalkSubmodulesOptions {
  /** Tree-ish to walk. Default: `HEAD`. */
  readonly ref?: RefName | ObjectId;
  /** Descend into nested submodules' own `.gitmodules`. Default: `false`. */
  readonly recursive?: boolean;
  /**
   * Cap on recursion depth. Default: `MAX_SUBMODULE_DEPTH`. Entries at exactly
   * this depth are yielded but not recursed into.
   */
  readonly maxDepth?: number;
}

export type { TreeDiff };

/**
 * Structured result returned by `bisectMidpoint`.
 *
 * Field semantics are faithful to `git rev-list --bisect-vars`:
 *  - `candidateCount` = `bisect_all`
 *  - `remainingIfGood` = `bisect_good` = candidateCount − reaches − 1
 *    (negative sentinel −1 when candidateCount = 1, meaning "no candidates
 *     remain if the midpoint tests good").
 *  - `remainingIfBad` = `bisect_bad` = reaches − 1
 *  - `remainingSteps` = `bisect_steps` = estimateSteps(candidateCount)
 */
export interface BisectMidpoint {
  readonly nextCommit: ObjectId;
  readonly candidateCount: number;
  /** Candidates still to test if `nextCommit` proves good; −1 when candidateCount = 1. */
  readonly remainingIfGood: number;
  /** Candidates still to test if `nextCommit` proves bad. */
  readonly remainingIfBad: number;
  /** Rough number of test rounds remaining; mirrors `git bisect_steps`. */
  readonly remainingSteps: number;
}
