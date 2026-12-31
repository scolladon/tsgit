import type { EolRoundTrip, RoundTripLoss } from '../eol/crlf-conversion.js';
import { sanitizeForDisplay, TsgitError } from '../error.js';
import type { HookName } from '../hooks/index.js';
import type { AmbiguousCandidate, CandidateReadFault } from '../objects/ambiguous-candidate.js';
import { MAX_OBJECT_ID_IN_ERROR, type ObjectType } from '../objects/error.js';
import type { FilePath, ObjectId, RefName } from '../objects/object-id.js';
import type { RevParseEntry } from '../objects/rev-parse-entry.js';
import type { ReceivePackResponse as ReportStatus } from '../protocol/receive-pack.js';
import type { RebaseTodoAction } from '../rebase/todo.js';
import type { PendingOperation } from '../sequencer/operation-labels.js';
import type { ConfigScope } from './config-scope.js';

/**
 * Per-reason fields `BUNDLE_BAD_HEADER` carries — exactly what each git line
 * needs. The `reason` literals are the discriminator; they live inline here
 * rather than in a separate alias so a member can never gain a reason without
 * declaring the fields that reason's git line requires.
 */
export type BundleBadHeaderDetails =
  | { readonly reason: 'not-a-bundle' }
  | { readonly reason: 'malformed-header'; readonly line: string; readonly length: number }
  | { readonly reason: 'unknown-capability'; readonly capability: string }
  | { readonly reason: 'unknown-hash-algorithm'; readonly algorithm: string };

/** Why git's `update_local_ref` refused a ref update a refspec without `+` asked for. */
export type FetchRejection = 'non-fast-forward' | 'would-clobber-existing-tag';

/** A local ref a fetch left at `oldId` instead of moving it to `newId`. */
export interface RejectedFetchUpdate {
  readonly name: RefName;
  readonly oldId: ObjectId;
  readonly newId: ObjectId;
  readonly rejection: FetchRejection;
}

/** One todo line git's parser rejects. */
export type RebaseTodoFault = {
  /** 1-based, as git numbers the todo's lines. */
  readonly line: number;
  readonly action: RebaseTodoAction;
  /** The line's revision as given, sanitised. */
  readonly revision: string;
} & (
  | { readonly reason: 'unresolvable' | 'missing-object' | 'merge-commit' | 'no-previous-commit' }
  | { readonly reason: 'not-a-commit'; readonly type: ObjectType }
);

export type CommandError =
  | {
      readonly code: 'WORKING_TREE_DIRTY';
      readonly localChanges: ReadonlyArray<FilePath>;
      readonly untracked: ReadonlyArray<FilePath>;
    }
  | {
      readonly code: 'PATHSPEC_NO_MATCH';
      readonly pattern: string;
      readonly patterns: readonly [string, ...string[]];
    }
  | { readonly code: 'PATHSPEC_OUTSIDE_REPO'; readonly path: FilePath }
  | { readonly code: 'PATHSPEC_BEYOND_SYMLINK'; readonly path: FilePath }
  | { readonly code: 'INVALID_PATH'; readonly path: string }
  | { readonly code: 'NOTHING_TO_COMMIT' }
  | { readonly code: 'EMPTY_COMMIT_MESSAGE' }
  | { readonly code: 'AUTHOR_UNCONFIGURED' }
  | { readonly code: 'BRANCH_EXISTS'; readonly name: RefName }
  | { readonly code: 'BRANCH_NOT_FOUND'; readonly name: RefName }
  | { readonly code: 'BRANCH_NOT_FULLY_MERGED'; readonly name: RefName }
  | { readonly code: 'TAG_EXISTS'; readonly name: RefName }
  | { readonly code: 'TAG_NOT_FOUND'; readonly name: RefName }
  | { readonly code: 'INVALID_URL'; readonly reason: string }
  | { readonly code: 'BLOCKED_HOST'; readonly host: string; readonly reason: string }
  | { readonly code: 'TOO_MANY_REDIRECTS'; readonly count: number }
  | { readonly code: 'UNSUPPORTED_SCHEME'; readonly scheme: string }
  | { readonly code: 'TARGET_DIRECTORY_NOT_EMPTY'; readonly path: FilePath }
  | { readonly code: 'REMOTE_ADVERTISES_NO_REFS' }
  | { readonly code: 'NO_PROMISOR_REMOTE' }
  | {
      readonly code: 'OCTOPUS_MERGE_FAILED';
      /** The head git's octopus could not merge on its own — the name it was given. */
      readonly head: string;
      readonly reason: OctopusFailureReason;
    }
  /** git's `refusing to merge unrelated histories`: the heads share no commit. */
  | { readonly code: 'UNRELATED_HISTORIES' }
  /** git's push `The current branch <b> has multiple upstream branches, refusing to push.` */
  | { readonly code: 'PUSH_MULTIPLE_UPSTREAMS'; readonly branch: RefName }
  /** git's pull `Cannot fast-forward to multiple branches.` */
  | { readonly code: 'FAST_FORWARD_MULTIPLE_BRANCHES' }
  | { readonly code: 'PULL_REBASE_MULTIPLE_BRANCHES' }
  | { readonly code: 'PULL_EMPTY_HEAD_MULTIPLE_BRANCHES' }
  | { readonly code: 'PULL_REBASE_UNBORN_INDEX' }
  | { readonly code: 'PULL_DIVERGENT_BRANCHES' }
  | {
      readonly code: 'NON_FAST_FORWARD';
      readonly ref: RefName;
      readonly local: ObjectId;
      readonly remote: ObjectId;
    }
  | {
      readonly code: 'PUSH_REJECTED';
      readonly ref: RefName;
      readonly reason: string;
      readonly reportStatus: ReportStatus;
    }
  | {
      readonly code: 'MERGE_HAS_CONFLICTS';
      readonly count: number;
      readonly paths: ReadonlyArray<FilePath>;
      readonly truncated?: boolean;
    }
  | {
      readonly code: 'CHECKOUT_OVERWRITE_DIRTY';
      readonly localChanges: ReadonlyArray<FilePath>;
      readonly untracked: ReadonlyArray<FilePath>;
    }
  | {
      readonly code: 'REVPARSE_AMBIGUOUS';
      readonly expression: string;
      readonly candidates: ReadonlyArray<ObjectId>;
    }
  | {
      /**
       * git's revision walk dying on a commit it could not parse: `Failed to
       * traverse parents of commit <commit>` while walking, or `revision walk
       * setup failed` (no `commit`) while limiting the walk.
       */
      readonly code: 'REVISION_WALK_FAILED';
      readonly commit?: ObjectId;
    }
  | {
      /** git's `could not find commit <id>`: a commit-graph parent an earlier lookup typed otherwise. */
      readonly code: 'COMMIT_LOOKUP_FAILED';
      readonly id: ObjectId;
    }
  | {
      /** git's `could not parse commit <id>`: a walk reached a parent that fails to parse. */
      readonly code: 'COMMIT_PARSE_FAILED';
      readonly id: ObjectId;
      /** What `rev-parse` had printed before refusing. */
      readonly printed?: ReadonlyArray<RevParseEntry>;
    }
  | {
      readonly code: 'REVPARSE_UNRESOLVED';
      readonly expression: string;
      /** What `rev-parse` had printed before refusing. */
      readonly printed?: ReadonlyArray<RevParseEntry>;
    }
  | {
      readonly code: 'PATH_NOT_IN_TREE';
      readonly rev: string;
      readonly path: string;
      /** What `rev-parse` had printed before refusing. */
      readonly printed?: ReadonlyArray<RevParseEntry>;
    }
  | { readonly code: 'WORKTREE_FILE_ABSENT'; readonly path: string }
  | { readonly code: 'EMPTY_PATHSPEC' }
  | {
      readonly code: 'OPERATION_IN_PROGRESS';
      readonly operation: PendingOperation;
    }
  | {
      readonly code: 'NO_OPERATION_IN_PROGRESS';
      readonly operation: PendingOperation;
    }
  | {
      /** The stopped step of a sequence was already committed: a skip has nothing to drop. */
      readonly code: 'NOTHING_TO_SKIP';
      readonly operation: PendingOperation;
    }
  | { readonly code: 'MAX_REFSPECS_EXCEEDED'; readonly count: number; readonly limit: number }
  | { readonly code: 'REMOTE_NOT_CONFIGURED'; readonly remote: string }
  | { readonly code: 'NO_UPSTREAM_CONFIGURED'; readonly branch: RefName }
  | ({ readonly code: 'BRANCH_MARK_UNRESOLVED' } & BranchMarkFailure)
  | ({ readonly code: 'REBASE_REVISION_INVALID' } & RebaseRevisionFailure)
  | { readonly code: 'REMOTE_EXISTS'; readonly remote: string }
  | { readonly code: 'REMOTE_NAME_INVALID'; readonly name: string; readonly reason: string }
  | { readonly code: 'INVALID_OPTION'; readonly option: string; readonly reason: string }
  | { readonly code: 'REPOSITORY_DISPOSED' }
  | {
      readonly code: 'ADAPTER_UNAVAILABLE';
      readonly runtime: 'node' | 'browser' | 'memory';
      readonly reason: string;
    }
  | {
      readonly code: 'OBJECT_FORMAT_CONFLICT';
      readonly requested: 'sha1' | 'sha256';
      readonly declared: 'sha1' | 'sha256';
      readonly source: 'option' | 'hash';
    }
  | {
      readonly code: 'WORKING_TREE_FILE_TOO_LARGE';
      readonly path: FilePath;
      readonly size: number;
      readonly limit: number;
    }
  | {
      readonly code: 'GITIGNORE_FILE_TOO_LARGE';
      readonly path: FilePath;
      readonly size: number;
      readonly limit: number;
    }
  | {
      readonly code: 'GITATTRIBUTES_FILE_TOO_LARGE';
      readonly path: FilePath;
      readonly size: number;
      readonly limit: number;
    }
  | {
      readonly code: 'SPARSE_PATTERN_FILE_TOO_LARGE';
      readonly path: FilePath;
      readonly size: number;
      readonly limit: number;
    }
  /** git's refusal of a cone directory: `directory` is the argument as given. */
  | {
      readonly code: 'SPARSE_DIRECTORY_INVALID';
      readonly directory: string;
      readonly reason: SparseDirectoryFault;
    }
  /** git's refusals of `sparse-checkout add` over a pattern file it cannot extend. */
  | { readonly code: 'SPARSE_PATTERNS_UNUSABLE'; readonly reason: 'absent' | 'not-cone' }
  | {
      readonly code: 'HOOK_FAILED';
      readonly hook: HookName;
      readonly exitCode: number;
      readonly stderr: string;
    }
  | {
      readonly code: 'CLEAN_FILTER_FAILED';
      readonly path: FilePath;
      readonly filter: string;
      /** Absent when the driver configures no clean command to run. */
      readonly exitCode?: number;
    }
  | {
      readonly code: 'EOL_ROUND_TRIP_UNSAFE';
      readonly path: FilePath;
      readonly loss: RoundTripLoss;
      readonly crlf: number;
      readonly loneLf: number;
    }
  | {
      readonly code: 'FILTER_UNSUPPORTED_CAPABILITY';
      readonly command: string;
      readonly capability: string;
    }
  | {
      readonly code: 'SMUDGE_FILTER_FAILED';
      readonly path: FilePath;
      readonly filter: string;
      /** Absent when the driver ran no smudge command, or its process answered no smudge. */
      readonly exitCode?: number;
    }
  | { readonly code: 'UPSTREAM_NOT_BRANCH'; readonly startPoint: string }
  | { readonly code: 'UPSTREAM_MISSING'; readonly startPoint: string }
  | {
      readonly code: 'CHECKOUT_DETACH_PATH_ARGUMENT';
      /** The switch argument as given. */
      readonly argument: string;
    }
  | {
      readonly code: 'TRACKING_AMBIGUOUS';
      readonly ref: RefName;
      readonly remotes: ReadonlyArray<string>;
    }
  | {
      readonly code: 'CHECKOUT_REMOTE_BRANCH_AMBIGUOUS';
      readonly name: string;
      /** Every remote whose tracking ref resolves, in config order. */
      readonly remotes: ReadonlyArray<string>;
    }
  | { readonly code: 'CHECKOUT_PATH_OR_TRACKING_BRANCH'; readonly name: string }
  | {
      readonly code: 'TRACKING_INHERIT_REBASE_MULTIPLE';
      readonly merges: ReadonlyArray<RefName>;
    }
  | {
      readonly code: 'TEXTCONV_FAILED';
      readonly command: string;
      /** Absent when the command could not be run at all. */
      readonly exitCode?: number;
    }
  | {
      readonly code: 'CONFIG_KEY_INVALID';
      readonly key: string;
      readonly reason: 'empty-section' | 'missing-name' | 'bad-character';
      readonly position?: number;
    }
  | {
      readonly code: 'CONFIG_VALUE_INVALID';
      readonly key: string;
      readonly reason: 'control-character';
      readonly position: number;
    }
  | {
      readonly code: 'CONFIG_PARSE_ERROR';
      readonly line: number;
      readonly source?: string;
      readonly partialSectionName?: string;
    }
  | {
      readonly code: 'CONFIG_MISSING_VALUE';
      readonly key: string;
      readonly source: string;
      readonly line: number;
    }
  | {
      readonly code: 'CONFIG_NEGATIVE_LENGTH';
      readonly key: string;
      readonly value: string;
      readonly source: string;
      readonly line: number;
    }
  | {
      readonly code: 'CONFIG_UNKNOWN_VALUE';
      readonly key: string;
      readonly value: string;
      readonly source: string;
      readonly line: number;
    }
  | { readonly code: 'MERGE_DRIVER_MISSING_COMMAND'; readonly name: string }
  | { readonly code: 'INCOMPATIBLE_OPTIONS'; readonly options: readonly [string, string] }
  | {
      readonly code: 'UNKNOWN_MERGE_STRATEGY';
      readonly strategy: string;
      readonly available: ReadonlyArray<string>;
    }
  | { readonly code: 'UNKNOWN_OPTION'; readonly option: string }
  | {
      readonly code: 'AMBIGUOUS_OPTION';
      readonly option: string;
      readonly candidates: readonly [string, string];
    }
  | { readonly code: 'BAD_BRANCH_MERGE_OPTIONS'; readonly branch: string; readonly reason: string }
  | { readonly code: 'UNKNOWN_STRATEGY_OPTION'; readonly option: string }
  | { readonly code: 'MERGE_STRATEGY_FAILED'; readonly strategy: string }
  | { readonly code: 'NO_MERGE_STRATEGY_HANDLED'; readonly strategies: ReadonlyArray<string> }
  | {
      readonly code: 'CONFIG_BAD_NUMERIC_VALUE';
      readonly key: string;
      readonly source: string;
      readonly value: string;
      readonly reason: 'invalid unit' | 'out of range';
    }
  | {
      readonly code: 'ENV_BAD_BOOLEAN_VALUE';
      readonly variable: string;
      readonly value: string;
    }
  | {
      readonly code: 'CONFIG_BAD_BOOLEAN_VALUE';
      readonly key: string;
      readonly source: string;
      readonly value: string;
    }
  | {
      readonly code: 'CONFIG_BAD_BOOLEAN_LITERAL';
      readonly key: string;
      readonly source: string;
      readonly value: string;
    }
  | {
      readonly code: 'CONFIG_BAD_DATE_VALUE';
      readonly value: string;
      readonly key?: string;
      readonly source?: string;
      readonly line?: number;
    }
  | { readonly code: 'EMPTY_COMMIT_SET' }
  | {
      readonly code: 'CANNOT_PICK_NON_COMMIT';
      /** The argument as given, or a range side. */
      readonly revision: string;
      /** The named object's own type — a tag when its chain ends short of a commit. */
      readonly type: ObjectType;
    }
  | {
      readonly code: 'BAD_OBJECT';
      /** The argument as the caller typed it (`'HEAD'` when the command defaults). */
      readonly revision: string;
    }
  | {
      readonly code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB';
      /** The argument as the caller typed it (`'HEAD'` when the command defaults). */
      readonly revision: string;
    }
  | {
      readonly code: 'BLAME_NON_COMMIT';
      /** The argument as the caller typed it (`'HEAD'` when the command defaults). */
      readonly revision: string;
    }
  | {
      readonly code: 'CHECKOUT_NON_COMMIT';
      /** The switch argument as given — git's `-` spelt `@{-1}`. */
      readonly revision: string;
    }
  | {
      readonly code: 'CHECKOUT_START_POINT_NOT_COMMIT';
      /** The start point as given, which names no revision. */
      readonly revision: string;
      /** The branch the switch would have created. */
      readonly branch: string;
    }
  | {
      readonly code: 'CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM';
      readonly value: string;
    }
  | {
      readonly code: 'CONFIG_INVALID_ENUM_VALUE';
      readonly key: string;
      readonly source: string;
      readonly value: string;
      readonly line: number;
    }
  | {
      readonly code: 'FSCK_UNKNOWN_MSG_ID';
      /** The lower-cased key half, as git names it in its own refusal. */
      readonly msgId: string;
      readonly source: string;
      readonly line: number;
    }
  | {
      readonly code: 'FSCK_CANNOT_DEMOTE';
      /** The lower-cased key half, as git names it in its own refusal. */
      readonly msgId: string;
      /** The severity word the entry asked for, as git names it. */
      readonly severity: string;
      readonly source: string;
      readonly line: number;
    }
  | {
      readonly code: 'FSCK_SKIP_LIST_UNREADABLE';
      /** The path as resolved, the one git names in its own refusal. */
      readonly path: string;
      /** The adapter's own code for why the read failed. */
      readonly reason: string;
    }
  | {
      readonly code: 'FSCK_SKIP_LIST_INVALID_NAME';
      /** The offending line, trimmed, as git echoes it. */
      readonly name: string;
      readonly path: string;
      /** 1-based line number inside the list file. */
      readonly line: number;
    }
  | { readonly code: 'CONFIG_BAD_ZLIB_LEVEL'; readonly level: number }
  | {
      readonly code: 'CONFIG_MULTIPLE_VALUES';
      readonly key: string;
      readonly count: number;
      readonly requested: 'read' | 'overwrite' | 'remove';
      readonly scope?: ConfigScope;
    }
  | { readonly code: 'CONFIG_INVALID_FILE'; readonly sectionName: string; readonly source: string }
  | {
      readonly code: 'CONFIG_SECTION_NOT_FOUND';
      readonly name: string;
      readonly scope: ConfigScope;
    }
  | {
      readonly code: 'CONFIG_SCOPE_NOT_AVAILABLE';
      readonly scope: ConfigScope;
      readonly reason:
        | 'browser-adapter'
        | 'home-unresolved'
        | 'worktree-extension-unset'
        | 'repository-not-accepted';
    }
  | { readonly code: 'CONFIG_SYSTEM_PATH_UNRESOLVED' }
  | {
      readonly code: 'MV_SOURCE_NOT_TRACKED';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | { readonly code: 'MV_BAD_SOURCE'; readonly source: FilePath; readonly destination: FilePath }
  | {
      readonly code: 'MV_SOURCE_CONFLICTED';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | {
      readonly code: 'MV_DESTINATION_EXISTS';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | { readonly code: 'MV_INTO_SELF'; readonly source: FilePath; readonly destination: FilePath }
  | {
      readonly code: 'MV_DESTINATION_NOT_DIRECTORY';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | {
      readonly code: 'MV_DESTINATION_DIRECTORY_MISSING';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | {
      readonly code: 'MV_DESTINATION_BEYOND_SYMLINK';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | {
      readonly code: 'MV_SOURCE_DIRECTORY_EMPTY';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | {
      readonly code: 'MV_MULTIPLE_SOURCES_SAME_TARGET';
      readonly source: FilePath;
      readonly destination: FilePath;
    }
  | {
      readonly code: 'MV_OVERLAPPING_SOURCES';
      readonly child: FilePath;
      readonly parent: FilePath;
    }
  | { readonly code: 'RM_STAGED_CHANGES'; readonly paths: ReadonlyArray<FilePath> }
  | { readonly code: 'RM_LOCAL_MODIFICATIONS'; readonly paths: ReadonlyArray<FilePath> }
  | { readonly code: 'RM_STAGED_AND_LOCAL_CHANGES'; readonly paths: ReadonlyArray<FilePath> }
  /** git rm's `not removing '<pathspec>' recursively without -r`. */
  | { readonly code: 'RM_RECURSIVE_WITHOUT_R'; readonly pattern: string }
  | { readonly code: 'NO_INITIAL_COMMIT' }
  | { readonly code: 'STASH_NOT_FOUND'; readonly index: number; readonly stackSize: number }
  | {
      readonly code: 'STASH_APPLY_WOULD_OVERWRITE';
      readonly paths: ReadonlyArray<FilePath>;
      readonly localChanges: ReadonlyArray<FilePath>;
      readonly untracked: ReadonlyArray<FilePath>;
      readonly untrackedNotRestored?: UntrackedNotRestored;
    }
  | {
      readonly code: 'STASH_UNTRACKED_NOT_RESTORED';
      /** Every untracked path that already existed, in index order; git prints `<path> already exists, no checkout` for each. */
      readonly existing: ReadonlyArray<FilePath>;
      /** The leading component where git stopped restoring; git prints `cannot create directory at '<path>': File exists`. Absent when nothing blocked. */
      readonly blockedAt?: FilePath;
    }
  | {
      readonly code: 'STASH_INDEX_CONFLICT';
      /** Every staged path that does not apply to the current index, in index order, or only the first path that is both a file and a directory once every other check passed; git prints `error: <path>: patch does not apply` (or `already exists in index`, `does not exist in index`, `wrong type`, `invalid path`) for each, then `error: conflicts in index. Try without --index.` */
      readonly paths: ReadonlyArray<FilePath>;
    }
  | {
      readonly code: 'AMBIGUOUS_OID_PREFIX';
      readonly prefix: string;
      /** The objects git's `hint:` lists, in its order: unreadable objects, tags, commits, trees, then blobs, each by id. */
      readonly candidates: ReadonlyArray<AmbiguousCandidate>;
      /** Every failed type read git made while sorting and showing the candidates, in read order; absent when none failed. */
      readonly readFaults?: ReadonlyArray<CandidateReadFault>;
      /** What `rev-parse` had printed before refusing. */
      readonly printed?: ReadonlyArray<RevParseEntry>;
    }
  | { readonly code: 'INVALID_SEQUENCER_TODO'; readonly reason: string }
  | { readonly code: 'REBASE_TODO_INVALID'; readonly faults: ReadonlyArray<RebaseTodoFault> }
  | { readonly code: 'CHERRY_PICK_MERGE_NO_MAINLINE'; readonly commit: ObjectId }
  | { readonly code: 'REVERT_MERGE_NO_MAINLINE'; readonly commit: ObjectId }
  | { readonly code: 'NO_NAMES'; readonly oid: ObjectId }
  | { readonly code: 'NO_ANNOTATED_NAMES'; readonly oid: ObjectId }
  | { readonly code: 'NO_REACHABLE_NAMES'; readonly oid: ObjectId }
  | { readonly code: 'NO_EXACT_MATCH'; readonly oid: ObjectId }
  | { readonly code: 'CANNOT_DESCRIBE'; readonly oid: ObjectId }
  | { readonly code: 'BUNDLE_EMPTY'; readonly reason: 'no-refs' }
  | {
      readonly code: 'INVALID_SYMMETRIC_RANGE';
      readonly expression: string;
      readonly nonCommits: ReadonlyArray<SymmetricRangeNonCommit>;
    }
  | { readonly code: 'INVALID_REVISION_RANGE'; readonly expression: string }
  | {
      /** git range-diff's `need two commit ranges`: `expression` excludes all it includes. */
      readonly code: 'NEED_TWO_COMMIT_RANGES';
      readonly expression: string;
    }
  | { readonly code: 'BUNDLE_READ_FAILED'; readonly path: string }
  | ({ readonly code: 'BUNDLE_BAD_HEADER'; readonly path: string } & BundleBadHeaderDetails)
  | {
      readonly code: 'BUNDLE_UNSUPPORTED_VERSION';
      readonly version: number;
    }
  | {
      readonly code: 'BUNDLE_PREREQUISITE_NOT_COMMIT';
      readonly oid: ObjectId;
      readonly objectType: string;
    }
  | {
      readonly code: 'BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH';
      readonly oid: ObjectId;
      readonly bundleAlgorithm: 'sha1' | 'sha256';
      readonly localAlgorithm: 'sha1' | 'sha256';
    }
  | { readonly code: 'NOTES_ALREADY_EXIST'; readonly object: ObjectId }
  | { readonly code: 'NOTES_OBJECT_HAS_NONE'; readonly object: ObjectId }
  | { readonly code: 'NOTES_REF_OUTSIDE'; readonly ref: string }
  | {
      readonly code: 'SIGNING_FAILED';
      readonly reason: 'off-node' | 'unsupported-format' | 'signer-failed';
      readonly format?: 'openpgp' | 'ssh' | 'x509';
      /** `signer-failed` only: the signer's captured stderr, which git prints with its refusal. */
      readonly output?: string;
    }
  | { readonly code: 'SIGNED_PUSH_UNSUPPORTED'; readonly remote: string }
  | { readonly code: 'ATOMIC_PUSH_UNSUPPORTED'; readonly remote: string }
  | {
      readonly code: 'PUSH_REFSPEC_UNMATCHED';
      readonly url: string;
      readonly unmatched: ReadonlyArray<PushUnmatchedRefspec>;
    }
  | {
      readonly code: 'PUSH_SRC_REFSPEC_UNMATCHED';
      readonly url: string;
      readonly unmatched: ReadonlyArray<PushUnmatchedSource>;
    }
  | { readonly code: 'PUSH_NO_REFS_IN_COMMON'; readonly url: string }
  | { readonly code: 'PUSH_DETACHED_NO_REFSPEC' }
  | { readonly code: 'REMOTE_REF_NOT_FOUND'; readonly ref: string }
  | {
      readonly code: 'FETCH_REFSPEC_CONFLICT';
      /** `cannot-fetch-both`: two fetched refs; `tracks-both`: two tracking updates. */
      readonly reason: 'cannot-fetch-both' | 'tracks-both';
      readonly target: string;
      readonly sources: readonly [string, string];
    }
  /** git fetch's `refusing to fetch into branch '<branch>' checked out at '<path>'`. */
  | {
      readonly code: 'FETCH_INTO_CHECKED_OUT_BRANCH';
      readonly branch: RefName;
      readonly path: string;
    }
  | {
      readonly code: 'FETCH_REJECTED';
      readonly remote: string;
      readonly rejected: ReadonlyArray<RejectedFetchUpdate>;
    }
  | {
      readonly code: 'PULL_NO_MERGE_CANDIDATES';
      readonly reason: PullNoMergeCandidatesReason;
      readonly remote: string;
      /** The configured `branch.<current>.merge`, for `merge-ref-not-fetched`. */
      readonly ref?: string;
    }
  | { readonly code: 'PUSH_DEFAULT_NOTHING' }
  | {
      readonly code: 'PUSH_REMOTE_NOT_UPSTREAM';
      readonly remote: string;
      readonly branch: RefName;
    }
  | {
      readonly code: 'PUSH_UPSTREAM_NAME_MISMATCH';
      readonly branch: RefName;
      readonly upstream: RefName;
    }
  | {
      readonly code: 'INVALID_PUSH_DEFAULT';
      readonly value: string;
      readonly source: string;
      readonly line: number;
    }
  | { readonly code: 'GREP_LINE_TOO_LONG'; readonly length: number; readonly limit: number }
  | {
      readonly code: 'FORMAT_PLACEHOLDER_UNSUPPORTED';
      readonly placeholder: string;
      readonly reason: FormatPlaceholderReason;
    }
  | {
      readonly code: 'TIMESTAMP_OUT_OF_RANGE';
      readonly reason: TimestampRangeReason;
      readonly timestamp: string;
      readonly zone: number;
    };

/** `before-epoch`: the zone puts the instant before 1970; `too-large`: the shifted instant exceeds what git's calendar holds. */
export type TimestampRangeReason = 'before-epoch' | 'too-large';

/** `not-supported`: git's `%(count)`/`%(total)` refusal; `unparsable`: a `%C(always,…)` it cannot parse. */
export type FormatPlaceholderReason = 'not-supported' | 'unparsable';

export const sanitize = sanitizeForDisplay;

/**
 * What an untracked-files restore left unwritten (it runs after any merge outcome: clean,
 * conflicted or refused): `existing`
 * is every path that already existed (git's `<path> already exists, no checkout`
 * lines, in index order); `blockedAt` is the leading component git names in
 * `cannot create directory at '<path>': File exists` when the restore stopped.
 */
export interface UntrackedNotRestored {
  readonly existing: ReadonlyArray<FilePath>;
  readonly blockedAt?: FilePath;
}

/**
 * The two would-overwrite refusal classes: `localChanges` is git's "Your local
 * changes …" block (tracked, locally-modified paths); `untracked` is git's "The
 * following untracked working tree files …" block (index-absent paths present on
 * disk). A refusal is raised when either array is non-empty.
 */
export interface WouldOverwriteClasses {
  readonly localChanges: ReadonlyArray<FilePath>;
  readonly untracked: ReadonlyArray<FilePath>;
}

export const workingTreeDirty = ({ localChanges, untracked }: WouldOverwriteClasses): TsgitError =>
  new TsgitError({ code: 'WORKING_TREE_DIRTY', localChanges, untracked });

export const pathspecNoMatch = (pattern: string, ...others: string[]): TsgitError =>
  new TsgitError({ code: 'PATHSPEC_NO_MATCH', pattern, patterns: [pattern, ...others] });

export const pathspecOutsideRepo = (path: FilePath): TsgitError =>
  new TsgitError({ code: 'PATHSPEC_OUTSIDE_REPO', path });

export const pathspecBeyondSymlink = (path: FilePath): TsgitError =>
  new TsgitError({ code: 'PATHSPEC_BEYOND_SYMLINK', path });

/** git's `strbuf_realpath` death: `path` is where resolution stopped, its resolved parent plus the failing component. */
export const invalidPath = (path: string): TsgitError =>
  new TsgitError({ code: 'INVALID_PATH', path });

export const nothingToCommit = (): TsgitError => new TsgitError({ code: 'NOTHING_TO_COMMIT' });

export const emptyCommitMessage = (): TsgitError =>
  new TsgitError({ code: 'EMPTY_COMMIT_MESSAGE' });

export const authorUnconfigured = (): TsgitError => new TsgitError({ code: 'AUTHOR_UNCONFIGURED' });

export const branchExists = (name: RefName): TsgitError =>
  new TsgitError({ code: 'BRANCH_EXISTS', name });

export const branchNotFound = (name: RefName): TsgitError =>
  new TsgitError({ code: 'BRANCH_NOT_FOUND', name });

export const branchNotFullyMerged = (name: RefName): TsgitError =>
  new TsgitError({ code: 'BRANCH_NOT_FULLY_MERGED', name });

export const tagExists = (name: RefName): TsgitError =>
  new TsgitError({ code: 'TAG_EXISTS', name });

export const tagNotFound = (name: RefName): TsgitError =>
  new TsgitError({ code: 'TAG_NOT_FOUND', name });

export const invalidUrl = (reason: string): TsgitError =>
  new TsgitError({ code: 'INVALID_URL', reason });

export const blockedHost = (host: string, reason: string): TsgitError =>
  new TsgitError({
    code: 'BLOCKED_HOST',
    host: sanitizeForDisplay(host),
    reason: sanitizeForDisplay(reason),
  });

export const tooManyRedirects = (count: number): TsgitError =>
  new TsgitError({ code: 'TOO_MANY_REDIRECTS', count });

export const unsupportedScheme = (scheme: string): TsgitError =>
  new TsgitError({ code: 'UNSUPPORTED_SCHEME', scheme });

export const targetDirectoryNotEmpty = (path: FilePath): TsgitError =>
  new TsgitError({ code: 'TARGET_DIRECTORY_NOT_EMPTY', path });

export const remoteAdvertisesNoRefs = (): TsgitError =>
  new TsgitError({ code: 'REMOTE_ADVERTISES_NO_REFS' });

export const noPromisorRemote = (): TsgitError => new TsgitError({ code: 'NO_PROMISOR_REMOTE' });

/**
 * Why git's octopus strategy gave up (`Merge with strategy octopus failed.`):
 * a head before the last left conflicts.
 */
export type OctopusFailureReason = 'conflict-before-last-head';

export const octopusMergeFailed = (head: string, reason: OctopusFailureReason): TsgitError =>
  new TsgitError({ code: 'OCTOPUS_MERGE_FAILED', head, reason });

export const unrelatedHistories = (): TsgitError => new TsgitError({ code: 'UNRELATED_HISTORIES' });

export const pushMultipleUpstreams = (branch: RefName): TsgitError =>
  new TsgitError({ code: 'PUSH_MULTIPLE_UPSTREAMS', branch });

export const fastForwardMultipleBranches = (): TsgitError =>
  new TsgitError({ code: 'FAST_FORWARD_MULTIPLE_BRANCHES' });

/** git pull's `Cannot rebase onto multiple branches.`: a rebasing pull fetched several heads. */
export const pullRebaseMultipleBranches = (): TsgitError =>
  new TsgitError({ code: 'PULL_REBASE_MULTIPLE_BRANCHES' });

/** git pull's `Cannot merge multiple branches into empty head.`: an unborn HEAD fetched several heads. */
export const pullEmptyHeadMultipleBranches = (): TsgitError =>
  new TsgitError({ code: 'PULL_EMPTY_HEAD_MULTIPLE_BRANCHES' });

/**
 * git pull's `Updating an unborn branch with changes added to the index.`: a
 * rebasing pull of an unborn HEAD refuses a non-empty index before it fetches.
 */
export const pullRebaseUnbornIndex = (): TsgitError =>
  new TsgitError({ code: 'PULL_REBASE_UNBORN_INDEX' });

/**
 * git pull's `Need to specify how to reconcile divergent branches.`: the
 * branches diverged and neither a rebase choice nor a fast-forward policy —
 * given or configured — says how to integrate them.
 */
export const pullDivergentBranches = (): TsgitError =>
  new TsgitError({ code: 'PULL_DIVERGENT_BRANCHES' });

export const nonFastForward = (ref: RefName, local: ObjectId, remote: ObjectId): TsgitError =>
  new TsgitError({ code: 'NON_FAST_FORWARD', ref, local, remote });

export const pushRejected = (
  ref: RefName,
  reason: string,
  reportStatus: ReportStatus,
): TsgitError => new TsgitError({ code: 'PUSH_REJECTED', ref, reason, reportStatus });

/**
 * Cap the number of paths embedded in `MERGE_HAS_CONFLICTS.data.paths`.
 * `mergeTrees` bounds the union of paths at `MAX_FLAT_TREE_ENTRIES`
 * (1,000,000), so an uncapped error payload could allocate tens of
 * megabytes inside a thrown error — amplified when callers log or
 * serialise the error. We truncate to the first N paths and set
 * `truncated: true` so observers can detect the elision.
 */
export const MAX_CONFLICT_PATHS_IN_ERROR = 100;

export const mergeHasConflicts = (
  count: number,
  paths: ReadonlyArray<FilePath> = [],
): TsgitError => {
  const truncated = paths.length > MAX_CONFLICT_PATHS_IN_ERROR;
  const cappedPaths = truncated ? paths.slice(0, MAX_CONFLICT_PATHS_IN_ERROR) : paths;
  return new TsgitError(
    truncated
      ? { code: 'MERGE_HAS_CONFLICTS', count, paths: cappedPaths, truncated: true }
      : { code: 'MERGE_HAS_CONFLICTS', count, paths: cappedPaths },
  );
};

export const checkoutOverwriteDirty = ({
  localChanges,
  untracked,
}: WouldOverwriteClasses): TsgitError =>
  new TsgitError({ code: 'CHECKOUT_OVERWRITE_DIRTY', localChanges, untracked });

export const revparseAmbiguous = (
  expression: string,
  candidates: ReadonlyArray<ObjectId>,
): TsgitError => new TsgitError({ code: 'REVPARSE_AMBIGUOUS', expression, candidates });

export const revisionWalkFailed = (commit?: ObjectId): TsgitError =>
  new TsgitError(
    commit === undefined
      ? { code: 'REVISION_WALK_FAILED' }
      : { code: 'REVISION_WALK_FAILED', commit },
  );

export const commitLookupFailed = (id: ObjectId): TsgitError =>
  new TsgitError({ code: 'COMMIT_LOOKUP_FAILED', id });

export const commitParseFailed = (
  id: ObjectId,
  printed?: ReadonlyArray<RevParseEntry>,
): TsgitError =>
  new TsgitError(
    printed === undefined
      ? { code: 'COMMIT_PARSE_FAILED', id }
      : { code: 'COMMIT_PARSE_FAILED', id, printed },
  );

export const revparseUnresolved = (expression: string): TsgitError =>
  new TsgitError({ code: 'REVPARSE_UNRESOLVED', expression });

export const pathNotInTree = (rev: string, path: string): TsgitError =>
  new TsgitError({
    code: 'PATH_NOT_IN_TREE',
    rev: sanitizeForDisplay(rev),
    path: sanitizeForDisplay(path),
  });

export const worktreeFileAbsent = (path: string): TsgitError =>
  new TsgitError({ code: 'WORKTREE_FILE_ABSENT', path: sanitizeForDisplay(path) });

export const emptyPathspec = (): TsgitError => new TsgitError({ code: 'EMPTY_PATHSPEC' });

export const operationInProgress = (operation: PendingOperation): TsgitError =>
  new TsgitError({ code: 'OPERATION_IN_PROGRESS', operation });

export const noOperationInProgress = (operation: PendingOperation): TsgitError =>
  new TsgitError({ code: 'NO_OPERATION_IN_PROGRESS', operation });

export const nothingToSkip = (operation: PendingOperation): TsgitError =>
  new TsgitError({ code: 'NOTHING_TO_SKIP', operation });

export const maxRefspecsExceeded = (count: number, limit: number): TsgitError =>
  new TsgitError({ code: 'MAX_REFSPECS_EXCEEDED', count, limit });

export const remoteNotConfigured = (remote: string): TsgitError =>
  new TsgitError({ code: 'REMOTE_NOT_CONFIGURED', remote });

export const noUpstreamConfigured = (branch: RefName): TsgitError =>
  new TsgitError({ code: 'NO_UPSTREAM_CONFIGURED', branch });

/**
 * Why git's `branch_get_upstream` / `branch_get_push` named no ref for a
 * `<branch>@{upstream}` or `<branch>@{push}` — git dies with the matching message.
 */
export type BranchMarkFailure =
  /** `HEAD does not point to a branch` */
  | { readonly reason: 'detached-head' }
  /** `no such branch: '<branch>'` */
  | { readonly reason: 'no-such-branch'; readonly branch: string }
  /** `no upstream configured for branch '<branch>'` */
  | { readonly reason: 'no-upstream'; readonly branch: string }
  /** `upstream branch '<upstream>' not stored as a remote-tracking branch` */
  | { readonly reason: 'upstream-not-tracked'; readonly upstream: string }
  /** `push refspecs for '<remote>' do not include '<branch>'` */
  | {
      readonly reason: 'push-refspecs-exclude-branch';
      readonly remote: string;
      readonly branch: string;
    }
  /** `push destination '<destination>' on remote '<remote>' has no local tracking branch` */
  | {
      readonly reason: 'push-destination-untracked';
      readonly destination: string;
      readonly remote: string;
    }
  /** `push has no destination (push.default is 'nothing')` */
  | { readonly reason: 'push-default-nothing' }
  /** `cannot resolve 'simple' push to a single destination` */
  | { readonly reason: 'simple-push-ambiguous' };

export const branchMarkUnresolved = (failure: BranchMarkFailure): TsgitError =>
  new TsgitError({ code: 'BRANCH_MARK_UNRESOLVED', ...failure });

/** Why git rebase found no commit in its `<upstream>` or `--onto <newbase>`; git dies with the matching message. */
export type RebaseRevisionFailure =
  /** `invalid upstream '<revision>'` */
  | { readonly reason: 'invalid-upstream'; readonly revision: string }
  /** `Does not point to a valid commit '<revision>'` */
  | { readonly reason: 'invalid-onto'; readonly revision: string }
  /** `'<revision>': need exactly one merge base` — an `A...B` onto */
  | { readonly reason: 'onto-merge-base-not-unique'; readonly revision: string };

export const rebaseRevisionInvalid = (failure: RebaseRevisionFailure): TsgitError =>
  new TsgitError({
    code: 'REBASE_REVISION_INVALID',
    reason: failure.reason,
    revision: sanitizeForDisplay(failure.revision),
  });

export const remoteExists = (remote: string): TsgitError =>
  new TsgitError({ code: 'REMOTE_EXISTS', remote });

export const remoteNameInvalid = (name: string, reason: string): TsgitError =>
  new TsgitError({
    code: 'REMOTE_NAME_INVALID',
    name: sanitizeForDisplay(name),
    reason: sanitizeForDisplay(reason),
  });

/**
 * A cherry-pick or revert whose arguments name no commit to replay — every
 * range is empty (`A..A`). git refuses before it touches the work tree or
 * writes any sequencer state.
 */
export const emptyCommitSet = (): TsgitError => new TsgitError({ code: 'EMPTY_COMMIT_SET' });

/** git's `sequencer_pick_revisions`: a named object that peels to no commit. */
export const cannotPickNonCommit = (revision: string, type: ObjectType): TsgitError =>
  new TsgitError({ code: 'CANNOT_PICK_NON_COMMIT', revision, type });

/** git's `revision.c` get_reference: the named object does not read. */
export const badObject = (revision: string): TsgitError =>
  new TsgitError({ code: 'BAD_OBJECT', revision });

/** git's `builtin/describe.c`: the target neither reads nor peels to a commit or blob. */
export const describeNeitherCommitNorBlob = (revision: string): TsgitError =>
  new TsgitError({ code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision });

/** git's `builtin/blame.c`: a named tag reads but its target is missing. */
export const blameNonCommit = (revision: string): TsgitError =>
  new TsgitError({ code: 'BLAME_NON_COMMIT', revision });

/** git checkout's `Cannot switch branch to a non-commit`: a tree-ish that peels to no commit. */
export const checkoutNonCommit = (revision: string): TsgitError =>
  new TsgitError({ code: 'CHECKOUT_NON_COMMIT', revision: sanitizeForDisplay(revision) });

/** git checkout `-b`'s start point that names no revision: no branch can be created from it. */
export const checkoutStartPointNotCommit = (revision: string, branch: string): TsgitError =>
  new TsgitError({
    code: 'CHECKOUT_START_POINT_NOT_COMMIT',
    revision: sanitizeForDisplay(revision),
    branch: sanitizeForDisplay(branch),
  });

export const invalidOption = (option: string, reason: string): TsgitError =>
  new TsgitError({ code: 'INVALID_OPTION', option, reason: sanitizeForDisplay(reason) });

export const repositoryDisposed = (): TsgitError => new TsgitError({ code: 'REPOSITORY_DISPOSED' });

export const adapterUnavailable = (
  runtime: 'node' | 'browser' | 'memory',
  reason: string,
): TsgitError =>
  new TsgitError({
    code: 'ADAPTER_UNAVAILABLE',
    runtime,
    reason: sanitizeForDisplay(reason),
  });

/**
 * Two of the object-algorithm channels (the `algorithm` option, the
 * repository's declared `extensions.objectFormat`, a caller-supplied `hash`
 * service's own algorithm) disagree. `source` names which channel
 * `requested` came from; `declared` is the other side of the disagreement —
 * not necessarily the repository's declared format (a `hash` vs `algorithm`
 * conflict names the option's value there). An option/config conflict, not
 * a repository property — raised outside the repository-format acceptance
 * tier, never from an `assert*` function.
 */
export const objectFormatConflict = (
  requested: 'sha1' | 'sha256',
  declared: 'sha1' | 'sha256',
  source: 'option' | 'hash',
): TsgitError => new TsgitError({ code: 'OBJECT_FORMAT_CONFLICT', requested, declared, source });

export const workingTreeFileTooLarge = (path: FilePath, size: number, limit: number): TsgitError =>
  new TsgitError({ code: 'WORKING_TREE_FILE_TOO_LARGE', path, size, limit });

export const gitignoreFileTooLarge = (path: FilePath, size: number, limit: number): TsgitError =>
  new TsgitError({ code: 'GITIGNORE_FILE_TOO_LARGE', path, size, limit });

export const gitattributesFileTooLarge = (
  path: FilePath,
  size: number,
  limit: number,
): TsgitError => new TsgitError({ code: 'GITATTRIBUTES_FILE_TOO_LARGE', path, size, limit });

export const sparsePatternFileTooLarge = (
  path: FilePath,
  size: number,
  limit: number,
): TsgitError => new TsgitError({ code: 'SPARSE_PATTERN_FILE_TOO_LARGE', path, size, limit });

export type SparseDirectoryFault =
  | 'leading-slash'
  | 'leading-exclamation-mark'
  | 'glob-character'
  | 'tracked-path'
  | 'outside-repository'
  | 'nul-byte';

export const sparseDirectoryInvalid = (
  directory: string,
  reason: SparseDirectoryFault,
): TsgitError => new TsgitError({ code: 'SPARSE_DIRECTORY_INVALID', directory, reason });

export const sparsePatternsUnusable = (reason: 'absent' | 'not-cone'): TsgitError =>
  new TsgitError({ code: 'SPARSE_PATTERNS_UNUSABLE', reason });

/**
 * Cap on the sanitised `stderr` snippet embedded in a `HOOK_FAILED` error,
 * measured in characters of the post-sanitisation string. A hook can emit
 * megabytes; an unbounded string inside a thrown error is an amplification
 * vector when callers log or serialise it.
 */
export const MAX_HOOK_STDERR_IN_ERROR = 4096;

export const hookFailed = (hook: HookName, exitCode: number, stderr: string): TsgitError =>
  new TsgitError({
    code: 'HOOK_FAILED',
    hook,
    exitCode,
    stderr: sanitizeForDisplay(stderr).slice(0, MAX_HOOK_STDERR_IN_ERROR),
  });

export const cleanFilterFailed = (path: FilePath, filter: string, exitCode?: number): TsgitError =>
  new TsgitError({
    code: 'CLEAN_FILTER_FAILED',
    path,
    filter,
    ...(exitCode !== undefined && { exitCode }),
  });

export const eolRoundTripUnsafe = (roundTrip: EolRoundTrip): TsgitError =>
  new TsgitError({
    code: 'EOL_ROUND_TRIP_UNSAFE',
    path: roundTrip.path,
    loss: roundTrip.loss,
    crlf: roundTrip.crlf,
    loneLf: roundTrip.loneLf,
  });

export const filterUnsupportedCapability = (command: string, capability: string): TsgitError =>
  new TsgitError({ code: 'FILTER_UNSUPPORTED_CAPABILITY', command, capability });

export const smudgeFilterFailed = (path: FilePath, filter: string, exitCode?: number): TsgitError =>
  new TsgitError({
    code: 'SMUDGE_FILTER_FAILED',
    path,
    filter,
    ...(exitCode !== undefined && { exitCode }),
  });

export const upstreamNotBranch = (startPoint: string): TsgitError =>
  new TsgitError({ code: 'UPSTREAM_NOT_BRANCH', startPoint });

export const upstreamMissing = (startPoint: string): TsgitError =>
  new TsgitError({ code: 'UPSTREAM_MISSING', startPoint });

/** git checkout's `--detach` with an argument no revision answers: it would read as a path. */
export const checkoutDetachPathArgument = (argument: string): TsgitError =>
  new TsgitError({ code: 'CHECKOUT_DETACH_PATH_ARGUMENT', argument: sanitizeForDisplay(argument) });

export const trackingAmbiguous = (ref: RefName, remotes: ReadonlyArray<string>): TsgitError =>
  new TsgitError({ code: 'TRACKING_AMBIGUOUS', ref, remotes });

/** git checkout's remote-branch guess: several remotes carry the name and no default remote picks one. */
export const checkoutRemoteBranchAmbiguous = (
  name: string,
  remotes: ReadonlyArray<string>,
): TsgitError =>
  new TsgitError({
    code: 'CHECKOUT_REMOTE_BRANCH_AMBIGUOUS',
    name: sanitizeForDisplay(name),
    remotes,
  });

/** git checkout's remote-branch guess: the name it would guess also names a path. */
export const checkoutPathOrTrackingBranch = (name: string): TsgitError =>
  new TsgitError({ code: 'CHECKOUT_PATH_OR_TRACKING_BRANCH', name: sanitizeForDisplay(name) });

export const trackingInheritRebaseMultiple = (merges: ReadonlyArray<RefName>): TsgitError =>
  new TsgitError({ code: 'TRACKING_INHERIT_REBASE_MULTIPLE', merges });

export const textconvFailed = (command: string, exitCode?: number): TsgitError =>
  new TsgitError({
    code: 'TEXTCONV_FAILED',
    command,
    ...(exitCode !== undefined && { exitCode }),
  });

export const configKeyInvalid = (
  key: string,
  reason: 'empty-section' | 'missing-name' | 'bad-character',
  position?: number,
): TsgitError =>
  new TsgitError(
    position === undefined
      ? { code: 'CONFIG_KEY_INVALID', key: sanitizeForDisplay(key), reason }
      : { code: 'CONFIG_KEY_INVALID', key: sanitizeForDisplay(key), reason, position },
  );

export const configValueInvalid = (key: string, position: number): TsgitError =>
  new TsgitError({
    code: 'CONFIG_VALUE_INVALID',
    key: sanitizeForDisplay(key),
    reason: 'control-character',
    position,
  });

/**
 * Malformed config value or header at the 1-based physical `line`. `source`
 * labels the file when the caller knows it. `partialSectionName` carries the
 * partially-accumulated section.subsection name at the failure point — present
 * only for malformed quoted-subsection headers (git's `invalid section name`).
 */
export const configParseError = (
  line: number,
  source?: string,
  partialSectionName?: string,
): TsgitError =>
  new TsgitError({
    code: 'CONFIG_PARSE_ERROR',
    line,
    ...(source !== undefined ? { source } : {}),
    ...(partialSectionName !== undefined ? { partialSectionName } : {}),
  });

/**
 * A string-typed config key is present-but-valueless (git's internal NULL) at the
 * 1-based `line` of `source`. `key` is the fully-qualified config key
 * (`'user.name'`, `'remote.origin.url'`). Lets a caller reconstruct git's two-line
 * `missing value for '<key>'` / `bad config variable '<key>' … at line <N>` refusal.
 */
export const configMissingValue = (key: string, source: string, line: number): TsgitError =>
  new TsgitError({ code: 'CONFIG_MISSING_VALUE', key: sanitizeForDisplay(key), source, line });

/**
 * A length-typed config key (`merge.log`, `merge.summary`) holds a negative
 * integer at the 1-based `line` of `source`: git's `<key>: negative length
 * <value>` error, which fails the config read as a `bad config variable`.
 */
export const configNegativeLength = (
  key: string,
  value: string,
  source: string,
  line: number,
): TsgitError =>
  new TsgitError({
    code: 'CONFIG_NEGATIVE_LENGTH',
    key: sanitizeForDisplay(key),
    value: sanitizeForDisplay(value),
    source,
    line,
  });

/**
 * A config key restricted to a set of names (`diff.algorithm`) holds none of
 * them, at the 1-based `line` of `source`: git's `unknown value for config
 * '<key>': <value>` — fatal on its own, or followed by `bad config variable
 * '<key>' in file '<source>' at line <line>` when the key is read with the
 * command's whole config.
 */
export const configUnknownValue = (
  key: string,
  value: string,
  source: string,
  line: number,
): TsgitError =>
  new TsgitError({
    code: 'CONFIG_UNKNOWN_VALUE',
    key: sanitizeForDisplay(key),
    value: sanitizeForDisplay(value),
    source,
    line,
  });

/**
 * Two options git refuses together, named by their git flags (`--squash`,
 * `--no-ff`): git's `options '<a>' and '<b>' cannot be used together`.
 */
export const incompatibleOptions = (first: string, second: string): TsgitError =>
  new TsgitError({ code: 'INCOMPATIBLE_OPTIONS', options: [first, second] });

/** git's `get_strategy` refusal: `strategy` is none of the `available` ones. */
export const unknownMergeStrategy = (
  strategy: string,
  available: ReadonlyArray<string>,
): TsgitError => new TsgitError({ code: 'UNKNOWN_MERGE_STRATEGY', strategy, available });

/**
 * git's `unknown option `<name>'` / `unknown switch `<c>'` (exit 129): a
 * command-line option git's option table does not hold, spelt with its dashes.
 */
export const unknownOption = (option: string): TsgitError =>
  new TsgitError({ code: 'UNKNOWN_OPTION', option: sanitizeForDisplay(option) });

/**
 * git's `ambiguous option: <arg> (could be --<a> or --<b>)`: an abbreviation
 * more than one long option starts; the candidates are the last two git saw.
 */
export const ambiguousOption = (
  option: string,
  candidates: readonly [string, string],
): TsgitError =>
  new TsgitError({ code: 'AMBIGUOUS_OPTION', option: sanitizeForDisplay(option), candidates });

/**
 * git's `Bad branch.<branch>.mergeoptions string: <reason>`: the branch's
 * mergeoptions do not split into a command line (`unclosed quote`,
 * `cmdline ends with \`).
 */
export const badBranchMergeOptions = (branch: string, reason: string): TsgitError =>
  new TsgitError({
    code: 'BAD_BRANCH_MERGE_OPTIONS',
    branch: sanitizeForDisplay(branch),
    reason,
  });

/** git's `unknown strategy option: -X<option>`: a `-X` value the merge strategy does not parse. */
export const unknownStrategyOption = (option: string): TsgitError =>
  new TsgitError({ code: 'UNKNOWN_STRATEGY_OPTION', option });

/** git's `Merge with strategy <s> failed.`: the strategy does not handle this merge. */
export const mergeStrategyFailed = (strategy: string): TsgitError =>
  new TsgitError({ code: 'MERGE_STRATEGY_FAILED', strategy });

/** git's `No merge strategy handled the merge.`: none of several strategies handles this merge. */
export const noMergeStrategyHandled = (strategies: ReadonlyArray<string>): TsgitError =>
  new TsgitError({ code: 'NO_MERGE_STRATEGY_HANDLED', strategies });

/**
 * A `[merge "<name>"]` section is registered (`name` and/or `recursive` set) but
 * configures no `driver` command, and `name` was selected for a content merge.
 * Mirrors git's lazy dispatch-time refusal — thrown only when the driver is
 * actually used, never for an unused driverless section.
 */
export const mergeDriverMissingCommand = (name: string): TsgitError =>
  new TsgitError({ code: 'MERGE_DRIVER_MISSING_COMMAND', name });

/**
 * An int-typed config key is present but its value cannot be parsed as a valid
 * git integer. `key` is the fully-qualified config key, `source` is the file path,
 * `value` is the raw read string (`''` for valueless), and `reason` is either
 * `'invalid unit'` (trailing garbage, no digits, empty) or `'out of range'`
 * (magnitude exceeds the signed 64-bit int range after scaling).
 */
export const configBadNumericValue = (
  key: string,
  source: string,
  value: string,
  reason: 'invalid unit' | 'out of range',
): TsgitError =>
  new TsgitError({
    code: 'CONFIG_BAD_NUMERIC_VALUE',
    key: sanitizeForDisplay(key),
    source,
    value: sanitizeForDisplay(value),
    reason,
  });

/**
 * A boolean-typed environment variable is set but its value fails git's boolean grammar
 * (git's `git_env_bool` die). `variable` is the variable name, `value` the raw string.
 */
export const envBadBooleanValue = (variable: string, value: string): TsgitError =>
  new TsgitError({
    code: 'ENV_BAD_BOOLEAN_VALUE',
    variable,
    value: sanitizeForDisplay(value),
  });

/**
 * A boolean-typed config key is present but its value fails git's boolean grammar
 * (not a recognised word, and not an integer in the C `int` range). `key` is the
 * fully-qualified config key (section and variable lower-cased, subsection verbatim),
 * `source` is the file path, `value` is the raw post-tokenizer string.
 */
export const configBadBooleanValue = (key: string, source: string, value: string): TsgitError =>
  new TsgitError({
    code: 'CONFIG_BAD_BOOLEAN_VALUE',
    key: sanitizeForDisplay(key),
    source,
    value: sanitizeForDisplay(value),
  });

/**
 * The `push.gpgSign` tri-state literal check fails its boolean fallback. Same shape as
 * `configBadBooleanValue`, distinct code — git reports a different message for this one
 * key (`invalid value for '<key>'` rather than `bad boolean config value '<v>' for '<k>'`).
 */
export const configBadBooleanLiteral = (key: string, source: string, value: string): TsgitError =>
  new TsgitError({
    code: 'CONFIG_BAD_BOOLEAN_LITERAL',
    key: sanitizeForDisplay(key),
    source,
    value: sanitizeForDisplay(value),
  });

/**
 * A date-expression config value (`gc.pruneExpire`, `gc.reflogExpire[Unreachable]`)
 * fails the supported grammar (`never`, `now`, `@<epoch>`, ISO-8601,
 * `<n>.<unit>.ago`). `gc.pruneExpire`'s caller resolves this from a plain
 * string with no config-file token to report, so `location` is omitted;
 * `gc.reflogExpire[Unreachable]`'s caller reads a config entry and passes its
 * key, source file and 1-based line.
 */
export const configBadDateValue = (
  value: string,
  location?: { readonly key: string; readonly source: string; readonly line: number },
): TsgitError =>
  new TsgitError({
    code: 'CONFIG_BAD_DATE_VALUE',
    value: sanitizeForDisplay(value),
    ...(location !== undefined
      ? { key: sanitizeForDisplay(location.key), source: location.source, line: location.line }
      : {}),
  });

/**
 * `fetch.negotiationAlgorithm` holds a value outside git's case-insensitive
 * `skipping` / `noop` / `consecutive` / `default` set. git reads it with the
 * other repo settings, so any command reaching the object store refuses on
 * it — `log` as much as `fetch`. Its refusal names the value alone.
 */
export const configUnknownNegotiationAlgorithm = (value: string): TsgitError =>
  new TsgitError({
    code: 'CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM',
    value: sanitizeForDisplay(value),
  });

/**
 * A string-typed config key restricted to a fixed, case-sensitive set of
 * literals (e.g. `extensions.objectFormat`'s `sha1`/`sha256`; `extensions.refStorage`
 * shares the identical grammar) holds a value outside that set. `key` is the
 * fully-qualified, lower-cased config key, `source` is the file path, `value`
 * is the raw post-tokenizer string — case preserved, since the grammar is
 * case-sensitive on the VALUE even though the key itself is lower-cased for
 * the message. A valueless entry is `CONFIG_MISSING_VALUE` instead, never
 * this code. `line` is the entry's 1-based config-file line — git names it in
 * the second line of its refusal (`fatal: bad config line <N> in file <F>`),
 * so a caller cannot reconstruct that line without it.
 */
export const configInvalidEnumValue = (
  key: string,
  source: string,
  value: string,
  line: number,
): TsgitError =>
  new TsgitError({
    code: 'CONFIG_INVALID_ENUM_VALUE',
    key: sanitizeForDisplay(key),
    source,
    value: sanitizeForDisplay(value),
    line,
  });

/**
 * An `[fsck]` entry names something no fsck check reports. git refuses the
 * whole audit rather than skipping the entry, naming the key half it
 * lower-cased; `source`/`line` locate the entry for a caller rebuilding
 * git's second refusal line.
 */
export const fsckUnknownMsgId = (msgId: string, source: string, line: number): TsgitError =>
  new TsgitError({
    code: 'FSCK_UNKNOWN_MSG_ID',
    msgId: sanitizeForDisplay(msgId),
    source,
    line,
  });

/**
 * An `[fsck]` entry asks a fatal msg-id for a severity softer than `error`.
 * git's `Cannot demote <id> to <type>` kills the whole audit before a single
 * object is read; `source`/`line` locate the entry for a caller rebuilding it.
 */
export const fsckCannotDemote = (
  msgId: string,
  severity: string,
  source: string,
  line: number,
): TsgitError =>
  new TsgitError({
    code: 'FSCK_CANNOT_DEMOTE',
    msgId: sanitizeForDisplay(msgId),
    severity: sanitizeForDisplay(severity),
    source,
    line,
  });

/** The object-name list `fsck.skipList` points at could not be read at all —
 *  git's `could not open object name list`, which kills the whole audit. */
export const fsckSkipListUnreadable = (path: string, reason: string): TsgitError =>
  new TsgitError({ code: 'FSCK_SKIP_LIST_UNREADABLE', path, reason });

/** A skip-list line that is not a full object name — git's `invalid object
 *  name`, which kills the whole audit rather than dropping the line. Echoing
 *  the line is git's own behaviour; echoing more of it than one object name
 *  could ever be is not, so the echo is capped there. */
export const fsckSkipListInvalidName = (name: string, path: string, line: number): TsgitError =>
  new TsgitError({
    code: 'FSCK_SKIP_LIST_INVALID_NAME',
    name: sanitizeForDisplay(name).slice(0, MAX_OBJECT_ID_IN_ERROR),
    path,
    line,
  });

/**
 * An int-typed zlib-level config key (`core.compression` / `core.loosecompression`)
 * is present and parses as a valid integer but falls outside zlib's accepted range
 * of `-1..9`. No key or file is embedded — git prints only the bare level value.
 */
export const configBadZlibLevel = (level: number): TsgitError =>
  new TsgitError({ code: 'CONFIG_BAD_ZLIB_LEVEL', level });

/**
 * A write operation was refused because the config file contains a malformed
 * quoted-subsection header. `sectionName` is the partially-accumulated
 * `section.subsection` name at the failure point (git's `invalid section name`
 * text); `source` is the file path.
 */
export const configInvalidFile = (sectionName: string, source: string): TsgitError =>
  new TsgitError({ code: 'CONFIG_INVALID_FILE', sectionName, source });

export const configMultipleValues = (
  key: string,
  count: number,
  requested: 'read' | 'overwrite' | 'remove',
  scope?: ConfigScope,
): TsgitError =>
  new TsgitError(
    scope === undefined
      ? { code: 'CONFIG_MULTIPLE_VALUES', key: sanitizeForDisplay(key), count, requested }
      : { code: 'CONFIG_MULTIPLE_VALUES', key: sanitizeForDisplay(key), count, requested, scope },
  );

export const configSectionNotFound = (name: string, scope: ConfigScope): TsgitError =>
  new TsgitError({
    code: 'CONFIG_SECTION_NOT_FOUND',
    name: sanitizeForDisplay(name),
    scope,
  });

export const configScopeNotAvailable = (
  scope: ConfigScope,
  reason: Extract<CommandError, { code: 'CONFIG_SCOPE_NOT_AVAILABLE' }>['reason'],
): TsgitError => new TsgitError({ code: 'CONFIG_SCOPE_NOT_AVAILABLE', scope, reason });

export const configSystemPathUnresolved = (): TsgitError =>
  new TsgitError({ code: 'CONFIG_SYSTEM_PATH_UNRESOLVED' });

// `mv` refusal factories. `source`/`destination` are already
// `validateWorkingTreePathOn`-checked (no NUL, no traversal) before any
// of these is constructed, so they are embedded verbatim — matching git, which
// prints the full relative paths in `source=…, destination=…`.
export const mvSourceNotTracked = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_SOURCE_NOT_TRACKED', source, destination });

export const mvBadSource = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_BAD_SOURCE', source, destination });

export const mvSourceConflicted = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_SOURCE_CONFLICTED', source, destination });

export const mvDestinationExists = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_DESTINATION_EXISTS', source, destination });

export const mvIntoSelf = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_INTO_SELF', source, destination });

export const mvDestinationNotDirectory = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_DESTINATION_NOT_DIRECTORY', source, destination });

export const mvDestinationDirectoryMissing = (
  source: FilePath,
  destination: FilePath,
): TsgitError => new TsgitError({ code: 'MV_DESTINATION_DIRECTORY_MISSING', source, destination });

export const mvDestinationBeyondSymlink = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_DESTINATION_BEYOND_SYMLINK', source, destination });

export const mvSourceDirectoryEmpty = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_SOURCE_DIRECTORY_EMPTY', source, destination });

export const mvMultipleSourcesSameTarget = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_MULTIPLE_SOURCES_SAME_TARGET', source, destination });

export const mvOverlappingSources = (child: FilePath, parent: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_OVERLAPPING_SOURCES', child, parent });

// `rm` safety-valve refusals (faithful to `git rm`'s `check_local_mod`). `paths`
// are already pathspec-validated index paths, embedded verbatim. The override per
// category: `RM_STAGED_CHANGES` / `RM_LOCAL_MODIFICATIONS` accept `--cached` or
// `-f`; `RM_STAGED_AND_LOCAL_CHANGES` accepts only `-f`.
export const rmStagedChanges = (paths: ReadonlyArray<FilePath>): TsgitError =>
  new TsgitError({ code: 'RM_STAGED_CHANGES', paths });

export const rmLocalModifications = (paths: ReadonlyArray<FilePath>): TsgitError =>
  new TsgitError({ code: 'RM_LOCAL_MODIFICATIONS', paths });

export const rmStagedAndLocalChanges = (paths: ReadonlyArray<FilePath>): TsgitError =>
  new TsgitError({ code: 'RM_STAGED_AND_LOCAL_CHANGES', paths });

/** A pathspec that only reached paths beneath a directory, without `-r`. `pattern`
 *  is the pathspec as the caller spelled it. */
export const rmRecursiveWithoutR = (pattern: string): TsgitError =>
  new TsgitError({ code: 'RM_RECURSIVE_WITHOUT_R', pattern });

// `stash` errors. `NO_INITIAL_COMMIT` mirrors git's refusal to stash on an
// unborn branch; `STASH_NOT_FOUND` carries the selector index + stack size so
// callers can render `stash@{index}`; `STASH_APPLY_WOULD_OVERWRITE` mirrors
// git's pre-merge "local changes would be overwritten" abort. `paths` are
// pathspec-validated index paths, embedded verbatim like `rm`/`mv`.
// `STASH_UNTRACKED_NOT_RESTORED` reports untracked files a clean apply could not write.
// `STASH_INDEX_CONFLICT` lists the staged paths an `--index` apply could not reinstate; nothing was written.
export const noInitialCommit = (): TsgitError => new TsgitError({ code: 'NO_INITIAL_COMMIT' });

export const stashNotFound = (index: number, stackSize: number): TsgitError =>
  new TsgitError({ code: 'STASH_NOT_FOUND', index, stackSize });

export const stashApplyWouldOverwrite = (
  { localChanges, untracked }: WouldOverwriteClasses,
  untrackedNotRestored?: UntrackedNotRestored,
): TsgitError =>
  new TsgitError({
    code: 'STASH_APPLY_WOULD_OVERWRITE',
    paths: [...localChanges, ...untracked],
    localChanges,
    untracked,
    ...(untrackedNotRestored === undefined ? {} : { untrackedNotRestored }),
  });

export const stashUntrackedNotRestored = ({
  existing,
  blockedAt,
}: UntrackedNotRestored): TsgitError =>
  new TsgitError({
    code: 'STASH_UNTRACKED_NOT_RESTORED',
    existing,
    ...(blockedAt === undefined ? {} : { blockedAt }),
  });

export const stashIndexConflict = (paths: ReadonlyArray<FilePath>): TsgitError =>
  new TsgitError({ code: 'STASH_INDEX_CONFLICT', paths });

// Abbreviated-oid resolution. `candidates` holds every match git's hint lists,
// uncapped as git's is; `prefix` is the validated 4–39-hex query, embedded verbatim.
export const ambiguousOidPrefix = (
  prefix: string,
  candidates: ReadonlyArray<AmbiguousCandidate>,
  readFaults: ReadonlyArray<CandidateReadFault> = [],
): TsgitError =>
  new TsgitError({
    code: 'AMBIGUOUS_OID_PREFIX',
    prefix,
    candidates,
    ...(readFaults.length === 0 ? {} : { readFaults }),
  });

// Corrupt `.git/sequencer/todo` line. `reason` embeds the offending line
// (sanitised — a mid-write crash can leave control bytes behind).
export const invalidSequencerTodo = (reason: string): TsgitError =>
  new TsgitError({ code: 'INVALID_SEQUENCER_TODO', reason: sanitizeForDisplay(reason) });

// git's todo parser reports every faulty line, then dies once.
export const rebaseTodoInvalid = (faults: ReadonlyArray<RebaseTodoFault>): TsgitError =>
  new TsgitError({
    code: 'REBASE_TODO_INVALID',
    faults: faults.map((f) => ({ ...f, revision: sanitizeForDisplay(f.revision) })),
  });

// Picking a merge commit with no chosen mainline (`-m`). `commit` is a validated
// 40-hex oid, embedded verbatim.
export const cherryPickMergeNoMainline = (commit: ObjectId): TsgitError =>
  new TsgitError({ code: 'CHERRY_PICK_MERGE_NO_MAINLINE', commit });

// Reverting a merge commit with no chosen mainline (`-m`). `commit` is a
// validated 40-hex oid, embedded verbatim.
export const revertMergeNoMainline = (commit: ObjectId): TsgitError =>
  new TsgitError({ code: 'REVERT_MERGE_NO_MAINLINE', commit });

// `describe` refusals, mirroring git's three "cannot describe" conditions plus
// the exact-match miss. `oid` is the validated 40-hex target, embedded verbatim.
// `NO_NAMES`: no tags/refs exist (or all filtered out). `NO_ANNOTATED_NAMES`:
// only lightweight tags exist in the default annotated-only mode.
// `NO_REACHABLE_NAMES`: tags exist but none qualify/reach the target.
// `NO_EXACT_MATCH`: `exactMatch` and the commit carries no tag.
export const noNames = (oid: ObjectId): TsgitError => new TsgitError({ code: 'NO_NAMES', oid });

export const noAnnotatedNames = (oid: ObjectId): TsgitError =>
  new TsgitError({ code: 'NO_ANNOTATED_NAMES', oid });

export const noReachableNames = (oid: ObjectId): TsgitError =>
  new TsgitError({ code: 'NO_REACHABLE_NAMES', oid });

export const noExactMatch = (oid: ObjectId): TsgitError =>
  new TsgitError({ code: 'NO_EXACT_MATCH', oid });

// `describe --contains` with `--no-undefined`: the target is reachable from no
// qualifying ref and `always` was not set (git: `cannot describe '<oid>'`).
export const cannotDescribe = (oid: ObjectId): TsgitError =>
  new TsgitError({ code: 'CANNOT_DESCRIBE', oid });

// `bundle create`'s refusal when no ref line survives the walk — git's
// `Refusing to create empty bundle.`; an empty pack is never refused.
export const bundleEmpty = (reason: 'no-refs'): TsgitError =>
  new TsgitError({ code: 'BUNDLE_EMPTY', reason });

/** One side of `A...B` that peels to no commit: the object as named, and the type it peels to. */
export interface SymmetricRangeNonCommit {
  readonly id: ObjectId;
  readonly type: ObjectType;
}

// `A...B` whose sides do not both peel to a commit — git's `error: object <id>
// is a <type>, not a commit` per such side, then `Invalid symmetric difference
// expression A...B`. `expression` is caller-supplied and sanitised.
export const invalidSymmetricRange = (
  expression: string,
  nonCommits: ReadonlyArray<SymmetricRangeNonCommit>,
): TsgitError =>
  new TsgitError({
    code: 'INVALID_SYMMETRIC_RANGE',
    expression: sanitizeForDisplay(expression),
    nonCommits,
  });

// git's `dotdot_missing` for `A..B`: either end names no object, or one whose
// parse failed. `expression` is caller-supplied and sanitised before embedding.
// git: `fatal: Invalid revision range <A..B>`.
export const invalidRevisionRange = (expression: string): TsgitError =>
  new TsgitError({ code: 'INVALID_REVISION_RANGE', expression: sanitizeForDisplay(expression) });

// `range-diff`'s `is_range_diff_range` refusal: `A..B` whose ends are one
// object, so the range includes nothing it does not exclude. `expression` is
// caller-supplied and sanitised. git: `fatal: need two commit ranges` (exit 129).
export const needTwoCommitRanges = (expression: string): TsgitError =>
  new TsgitError({ code: 'NEED_TWO_COMMIT_RANGES', expression: sanitizeForDisplay(expression) });

// `bundle verify`/`bundle list-heads` open-failure: the path does not exist or is
// unreadable. `path` is caller-supplied and sanitised before embedding.
// git: `error: could not open '<path>'`.
export const bundleReadFailed = (path: string): TsgitError =>
  new TsgitError({ code: 'BUNDLE_READ_FAILED', path: sanitizeForDisplay(path) });

// `bundle verify`/`bundle list-heads` header-parse failure: the file opened but
// its content does not conform to the bundle header grammar — a magic line
// that names neither v2 nor v3, a content line that doesn't fit the
// prerequisite/ref shape (or arrives before a v3 header's algorithm is
// known), or a capability line naming neither a recognised capability nor a
// supported hash algorithm. `details` carries the fields the matching git
// line needs (`error: unrecognized header: <line> (<len>)`,
// `error: unknown capability '<text>'`, or
// `error: unrecognized bundle hash algorithm: <value>`).
/**
 * Longest run of bundle-derived text echoed into a refusal payload. Bundle
 * bytes are untrusted and a header line is unbounded — `findBlankLineOffset`
 * scans the whole file for its terminator, so a crafted first line can be
 * megabytes. The offending text is still reported, just bounded and stripped
 * of control bytes, the same treatment `HOOK_FAILED` gives captured stderr.
 * `length` deliberately keeps the TRUE pre-truncation byte count, because git
 * prints that number and a caller reconstructs its line from this field.
 */
export const MAX_BUNDLE_DETAIL_IN_ERROR = 256;

const boundedDetail = (details: BundleBadHeaderDetails): BundleBadHeaderDetails => {
  switch (details.reason) {
    case 'malformed-header':
      return {
        ...details,
        line: sanitizeForDisplay(details.line).slice(0, MAX_BUNDLE_DETAIL_IN_ERROR),
      };
    case 'unknown-capability':
      return {
        ...details,
        capability: sanitizeForDisplay(details.capability).slice(0, MAX_BUNDLE_DETAIL_IN_ERROR),
      };
    case 'unknown-hash-algorithm':
      return {
        ...details,
        algorithm: sanitizeForDisplay(details.algorithm).slice(0, MAX_BUNDLE_DETAIL_IN_ERROR),
      };
    case 'not-a-bundle':
      return details;
  }
};

export const bundleBadHeader = (path: string, details: BundleBadHeaderDetails): TsgitError =>
  new TsgitError({
    code: 'BUNDLE_BAD_HEADER',
    path: sanitizeForDisplay(path),
    ...boundedDetail(details),
  });

// The ONLY producer of `BUNDLE_UNSUPPORTED_VERSION`: `bundle create` refuses a
// version `serializeBundleHeader` cannot honour — either outside {2, 3}, or 2
// while the selected algorithm requires 3. There is no read-side counterpart:
// a magic line naming neither v2 nor v3 is not a bundle at all, and
// `parseBundleHeader` reports it as `BUNDLE_BAD_HEADER { reason:
// 'not-a-bundle' }`.
export const bundleUnsupportedSerializeVersion = (version: number): TsgitError =>
  new TsgitError({ code: 'BUNDLE_UNSUPPORTED_VERSION', version });

// `bundle create` internal-invariant guard: a boundary oid resolved to a
// non-commit object. Boundary oids are always commits by construction (they
// come from `peel(ctx, oid, 'commit')`); this error surfaces store corruption.
export const bundlePrerequisiteNotCommit = (oid: ObjectId, objectType: string): TsgitError =>
  new TsgitError({ code: 'BUNDLE_PREREQUISITE_NOT_COMMIT', oid, objectType });

// `bundle verify` cross-format refusal: a prerequisite oid is declared under an
// algorithm the verifying repository does not itself use — git can never map
// such an oid to a local object, so it refuses `fatal: missing mapping of <oid>
// to <local-algo>`, exit 128, distinct from (and raised BEFORE) the plain
// absent-prerequisite check, which keeps its own exit-1 shape.
export const bundlePrerequisiteAlgorithmMismatch = (
  oid: ObjectId,
  bundleAlgorithm: 'sha1' | 'sha256',
  localAlgorithm: 'sha1' | 'sha256',
): TsgitError =>
  new TsgitError({
    code: 'BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH',
    oid,
    bundleAlgorithm,
    localAlgorithm,
  });

// `notes add` refusal when a note already exists and `force` was not set.
// git: `error: Cannot add notes. Found existing notes for object <oid>.`
export const notesAlreadyExist = (object: ObjectId): TsgitError =>
  new TsgitError({ code: 'NOTES_ALREADY_EXIST', object });

// `notes remove` refusal when the target object carries no note.
// git: `error: Object <oid> has no note`
export const notesObjectHasNone = (object: ObjectId): TsgitError =>
  new TsgitError({ code: 'NOTES_OBJECT_HAS_NONE', object });

// notes-ref refusal when GIT_NOTES_REF / core.notesRef names a ref outside
// refs/notes/. git uses env/config values verbatim (no expansion) and refuses:
// `fatal: refusing to <subcommand> notes in <ref> (outside of refs/notes/)`.
export const notesRefOutside = (ref: string): TsgitError =>
  new TsgitError({ code: 'NOTES_REF_OUTSIDE', ref });

// Signing refusal before any signer ran (off-node — no CommandRunner;
// unsupported-format — x509). Nothing is written when this is thrown.
export const signingFailed = (
  reason: 'off-node' | 'unsupported-format',
  format?: 'openpgp' | 'ssh' | 'x509',
): TsgitError =>
  new TsgitError(
    format === undefined
      ? { code: 'SIGNING_FAILED', reason }
      : { code: 'SIGNING_FAILED', reason, format },
  );

// Signing refusal: the signer ran but produced no usable signature (non-zero
// exit, no `SIG_CREATED` status from gpg, or no well-formed armor). Carries
// the signer's stderr, which git prints after `gpg failed to sign the data`.
// Nothing is written when this is thrown.
export const signerFailed = (format: 'openpgp' | 'ssh' | 'x509', output: string): TsgitError =>
  new TsgitError({ code: 'SIGNING_FAILED', reason: 'signer-failed', format, output });

// Refusal: `--signed` (mode 'yes') was requested but the receiving end's
// capability advertisement carries no `push-cert` token. Thrown before any
// signing attempt or wire exchange — the push is aborted, nothing is sent.
export const signedPushUnsupported = (remote: string): TsgitError =>
  new TsgitError({ code: 'SIGNED_PUSH_UNSUPPORTED', remote });

/**
 * Why a push refspec's destination matched no single remote ref: git's
 * `unable to delete '<dst>': remote ref does not exist` and
 * `dst refspec <dst> matches more than one`.
 */
export interface PushUnmatchedRefspec {
  readonly dst: string;
  readonly reason: 'remote-ref-missing' | 'ambiguous';
}

// Refusal: one or more refspecs matched no single remote ref. git reports each
// and then sends nothing at all.
export const pushRefspecUnmatched = (
  url: string,
  unmatched: ReadonlyArray<PushUnmatchedRefspec>,
): TsgitError => new TsgitError({ code: 'PUSH_REFSPEC_UNMATCHED', url, unmatched });

/**
 * Why a push refspec's source matched no single local ref: git's
 * `src refspec <src> matches more than one` and `src refspec <src> does not match any`.
 */
export interface PushUnmatchedSource {
  readonly src: string;
  readonly reason: 'ambiguous' | 'no-match';
}

// Refusal: one or more refspec sources matched no single local ref. Every source
// is checked before connecting; nothing is sent and no hook runs.
export const pushSourceUnmatched = (
  url: string,
  unmatched: ReadonlyArray<PushUnmatchedSource>,
): TsgitError => new TsgitError({ code: 'PUSH_SRC_REFSPEC_UNMATCHED', url, unmatched });

// Refusal: a matching push to a peer that advertises no ref, raised after the
// pre-push hook and before the send gates.
export const pushNoRefsInCommon = (url: string): TsgitError =>
  new TsgitError({ code: 'PUSH_NO_REFS_IN_COMMON', url });

// Refusal: a fetch refspec naming one remote ref the remote does not advertise.
export const remoteRefNotFound = (ref: string): TsgitError =>
  new TsgitError({ code: 'REMOTE_REF_NOT_FOUND', ref });

// Refusal: git's `ref_remove_duplicates` — two remote refs mapped onto one local ref.
export const fetchRefspecConflict = (
  reason: 'cannot-fetch-both' | 'tracks-both',
  target: string,
  sources: readonly [string, string],
): TsgitError => new TsgitError({ code: 'FETCH_REFSPEC_CONFLICT', reason, target, sources });

// Refusal: git's `check_not_current_branch` — a refspec writes a branch a worktree holds.
export const fetchIntoCheckedOutBranch = (branch: RefName, path: string): TsgitError =>
  new TsgitError({ code: 'FETCH_INTO_CHECKED_OUT_BRANCH', branch, path });

/** Why git's `die_no_merge_candidates` found nothing to merge in FETCH_HEAD. */
// Refusal: a pull whose fetch rejected a ref update, as git's pull stops on fetch's exit 1.
export const fetchRejected = (
  remote: string,
  rejected: ReadonlyArray<RejectedFetchUpdate>,
): TsgitError => new TsgitError({ code: 'FETCH_REJECTED', remote, rejected });

export type PullNoMergeCandidatesReason =
  'refspec-unmatched' | 'not-default-remote' | 'merge-ref-not-fetched';

// Refusal: a pull whose fetch marked no ref for merging.
export const pullNoMergeCandidates = (
  reason: PullNoMergeCandidatesReason,
  remote: string,
  ref?: string,
): TsgitError =>
  new TsgitError(
    ref === undefined
      ? { code: 'PULL_NO_MERGE_CANDIDATES', reason, remote }
      : { code: 'PULL_NO_MERGE_CANDIDATES', reason, remote, ref },
  );

// Refusal: an atomic push to a server whose advertisement carries no `atomic`
// token. Thrown after the `pre-push` hook and before anything is sent.
export const atomicPushUnsupported = (remote: string): TsgitError =>
  new TsgitError({ code: 'ATOMIC_PUSH_UNSUPPORTED', remote });

// Refusal: `push.default=current` needs the branch HEAD currently points
// at, but HEAD is detached. Thrown before the remote is resolved or
// contacted — mirrors real git's own refspec-selection-time refusal.
export const pushDetachedNoRefspec = (): TsgitError =>
  new TsgitError({ code: 'PUSH_DETACHED_NO_REFSPEC' });

// Refusal: `push.default=nothing` never has a default refspec to push —
// always refuses, regardless of HEAD state, before the remote is resolved
// or contacted. Mirrors real git's own refspec-selection-time refusal.
export const pushDefaultNothing = (): TsgitError =>
  new TsgitError({ code: 'PUSH_DEFAULT_NOTHING' });

// Refusal: `push.default=upstream` requires the resolved push remote to be
// the branch's upstream (triangular workflows are rejected). This dominates
// even when no `branch.<name>.merge` is configured — real git checks the
// triangular condition before checking for a configured upstream.
export const pushRemoteNotUpstream = (remote: string, branch: RefName): TsgitError =>
  new TsgitError({ code: 'PUSH_REMOTE_NOT_UPSTREAM', remote, branch });

// Refusal: `push.default=simple` requires the configured upstream
// (`branch.<name>.merge`) to share the current branch's short name —
// unlike `upstream`, which pushes to any configured merge ref regardless
// of name.
export const pushUpstreamNameMismatch = (branch: RefName, upstream: RefName): TsgitError =>
  new TsgitError({ code: 'PUSH_UPSTREAM_NAME_MISMATCH', branch, upstream });

// Refusal: `push.default` is set to a value that is not one of `nothing`,
// `current`, `upstream`, `simple`, or `matching` (after the `tracking` →
// `upstream` alias). Real git validates this on the config-read cold path,
// before resolving the remote or refspec — the value is reported verbatim,
// case-sensitive.
export const invalidPushDefault = (value: string, source: string, line: number): TsgitError =>
  new TsgitError({ code: 'INVALID_PUSH_DEFAULT', value, source, line });

// `grep` refusal: a single line's bytes exceed the JS engine's maximum string
// length, so the byte->Latin-1 decode that lets a caller `RegExp` run over the
// line (`domain/grep/matcher.ts`) cannot materialise it as a string at all —
// decoding it would otherwise throw a bare `RangeError: Invalid string length`.
// `length` is the line's byte count, `limit` the decode ceiling. Fixed-string
// patterns never reach this: they match on raw bytes, with no decode.
export const grepLineTooLong = (length: number, limit: number): TsgitError =>
  new TsgitError({ code: 'GREP_LINE_TOO_LONG', length, limit });

const UNPARSABLE_COLOR = '%C';

// `$Format:` expansion reached a placeholder git dies on. `%C` stands for an
// unparsable `%C(always,…)` spec, which git reports as a format parse failure.
export const formatPlaceholderUnsupported = (placeholder: string): TsgitError =>
  new TsgitError({
    code: 'FORMAT_PLACEHOLDER_UNSUPPORTED',
    placeholder,
    reason: placeholder === UNPARSABLE_COLOR ? 'unparsable' : 'not-supported',
  });

// `timestamp` is the decimal text git prints: the author's for `before-epoch`, the zone-shifted one for `too-large`.
export const timestampOutOfRange = (
  reason: TimestampRangeReason,
  timestamp: bigint,
  zone: number,
): TsgitError =>
  new TsgitError({ code: 'TIMESTAMP_OUT_OF_RANGE', reason, timestamp: String(timestamp), zone });
