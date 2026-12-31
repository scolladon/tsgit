import type { CommandError, RejectedFetchUpdate } from './commands/error.js';
import type { CommitGraphError } from './commit/error.js';
import type { DiffError } from './diff/error.js';
import type { IndexError } from './git-index/error.js';
import type { MergeError } from './merge/error.js';
import type { DomainObjectError } from './objects/error.js';
import type { ProtocolError } from './protocol/error.js';
import type { ReflogError } from './reflog/error.js';
import type { RefsError } from './refs/error.js';
import type { RepositoryError } from './repository/error.js';
import type { WorkdirStat } from './snapshot/workdir-entry-row.js';
import type { StorageError } from './storage/error.js';
import type { SubmoduleError } from './submodule/error.js';
import type { WorktreeError } from './worktree/error.js';

export type AdapterError =
  | { readonly code: 'FILE_NOT_FOUND'; readonly path: string }
  | { readonly code: 'PATH_TOO_LONG'; readonly path: string }
  | { readonly code: 'FILE_EXISTS'; readonly path: string }
  | { readonly code: 'NOT_A_DIRECTORY'; readonly path: string }
  | { readonly code: 'DIRECTORY_NOT_EMPTY'; readonly path: string }
  | { readonly code: 'PERMISSION_DENIED'; readonly path: string }
  | {
      readonly code: 'UNSUPPORTED_OPERATION';
      readonly operation: string;
      readonly reason: string;
    }
  | { readonly code: 'HASH_FAILED'; readonly reason: string }
  | { readonly code: 'COMPRESS_FAILED'; readonly reason: string }
  | { readonly code: 'DECOMPRESS_FAILED'; readonly reason: string }
  | { readonly code: 'HTTP_ERROR'; readonly statusCode: number; readonly reason: string }
  | { readonly code: 'NETWORK_ERROR'; readonly reason: string };

/** Cross-cutting application-tier codes raised by primitives (not adapters). */
export type ApplicationError =
  | { readonly code: 'INVALID_WALK_INPUT'; readonly reason: string }
  | { readonly code: 'INVALID_COMMIT_NAME'; readonly name: string }
  | { readonly code: 'OPERATION_ABORTED' }
  | {
      readonly code: 'RESOURCE_LOCKED';
      readonly resource: 'index' | 'ref' | 'commit-graph' | 'sparse-checkout' | 'config';
      readonly path: string;
      readonly mtimeMs?: number;
    }
  | {
      readonly code: 'PACK_TOO_LARGE';
      readonly objectCount: number;
      readonly limit: number;
    }
  | { readonly code: 'PACK_ARTIFACT_MISMATCH'; readonly path: string }
  | {
      readonly code: 'SHALLOW_FILE_MALFORMED';
      readonly reason: string;
      readonly lineNumber: number;
    }
  | { readonly code: 'SNAPSHOT_REQUIRED'; readonly reason: string }
  | {
      readonly code: 'WORKDIR_RACE';
      readonly path: string;
      readonly observed: WorkdirStat;
      readonly current: WorkdirStat;
    }
  | {
      readonly code: 'ORDER_INVARIANT_VIOLATION';
      readonly previous: string;
      readonly current: string;
    };

export type TsgitErrorData =
  | DomainObjectError
  | StorageError
  | RefsError
  | ReflogError
  | IndexError
  | AdapterError
  | DiffError
  | MergeError
  | ApplicationError
  | ProtocolError
  | RepositoryError
  | CommandError
  | SubmoduleError
  | WorktreeError
  | CommitGraphError;

export class TsgitError extends Error {
  override readonly name = 'TsgitError';

  constructor(readonly data: TsgitErrorData) {
    super(`${data.code}: ${extractDetail(data)}`);
  }
}

/** @internal */
export function basename(path: string): string {
  const segments = path.split(/[/\\]/);
  // Stryker disable next-line ArithmeticOperator: equivalent — starting `i` at `segments.length + 1`
  // (instead of `- 1`) only performs extra `segments[i] === undefined` skips before landing on the
  // same real index, so the returned value is identical for every input.
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (segment !== undefined && segment !== '') {
      return segment;
    }
  }
  return path;
}

/**
 * The directory portion of a POSIX repo-relative path: everything before the
 * final `/`. A path with no `/` (a root-level leaf) yields `''`. Unlike
 * `basename`, this is POSIX-only (`/` separator) — working-tree paths are always
 * normalised to POSIX before reaching it.
 */
export function dirname(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/**
 * Render a string safely into an error payload: tab and newline survive, every
 * other control or non-ASCII byte becomes a visible `\xNN` escape. Used
 * wherever untrusted input (hook stderr, config values, bundle header text, a
 * peer's advertised capability) reaches a message a caller may log.
 */
export const sanitizeForDisplay = (s: string): string => {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || (code >= 0x20 && code <= 0x7e)) {
      out += s[i];
    } else {
      out += `\\x${code.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
};

export const fileNotFound = (path: string): TsgitError =>
  new TsgitError({ code: 'FILE_NOT_FOUND', path });

/** The file system refused a path component or the whole path as too long (`ENAMETOOLONG`); git's files backend treats a loose ref whose `lstat` fails that way as not resolving. */
export const pathTooLong = (path: string): TsgitError =>
  new TsgitError({ code: 'PATH_TOO_LONG', path });

export const fileExists = (path: string): TsgitError =>
  new TsgitError({ code: 'FILE_EXISTS', path });

export const notADirectory = (path: string): TsgitError =>
  new TsgitError({ code: 'NOT_A_DIRECTORY', path });

export const directoryNotEmpty = (path: string): TsgitError =>
  new TsgitError({ code: 'DIRECTORY_NOT_EMPTY', path });

export const permissionDenied = (path: string): TsgitError =>
  new TsgitError({ code: 'PERMISSION_DENIED', path });

export const unsupportedOperation = (operation: string, reason: string): TsgitError =>
  new TsgitError({ code: 'UNSUPPORTED_OPERATION', operation, reason });

export const hashFailed = (reason: string): TsgitError =>
  new TsgitError({ code: 'HASH_FAILED', reason });

export const compressFailed = (reason: string): TsgitError =>
  new TsgitError({ code: 'COMPRESS_FAILED', reason });

export const decompressFailed = (reason: string): TsgitError =>
  new TsgitError({ code: 'DECOMPRESS_FAILED', reason });

export const httpError = (statusCode: number, reason: string): TsgitError =>
  new TsgitError({ code: 'HTTP_ERROR', statusCode, reason });

export const networkError = (reason: string): TsgitError =>
  new TsgitError({ code: 'NETWORK_ERROR', reason });

export const invalidWalkInput = (reason: string): TsgitError =>
  new TsgitError({ code: 'INVALID_WALK_INPUT', reason });

/** git's `Not a valid commit name <name>`: an argument a command looks up as a commit names none. */
export const invalidCommitName = (name: string): TsgitError =>
  new TsgitError({ code: 'INVALID_COMMIT_NAME', name });

/** An artefact already occupying a content-addressed pack name holds different
 *  bytes — git's finalize step refuses this rather than overwriting. */
export const packArtifactMismatch = (path: string): TsgitError =>
  new TsgitError({ code: 'PACK_ARTIFACT_MISMATCH', path });

/**
 * `.git/shallow` violates git's strict line grammar (blank/short/non-hex
 * line, or exceeds the parser's entry-count cap). Carries a `reason` and the
 * 1-based `lineNumber` of the offending line — never the raw line bytes,
 * since `.git/shallow` content is remote-influenced (a fetch persists
 * whatever `shallow` pkt-lines the server sends).
 */
export const shallowFileMalformed = (reason: string, lineNumber: number): TsgitError =>
  new TsgitError({ code: 'SHALLOW_FILE_MALFORMED', reason, lineNumber });

export const operationAborted = (): TsgitError => new TsgitError({ code: 'OPERATION_ABORTED' });

export const snapshotRequired = (reason: string): TsgitError =>
  new TsgitError({ code: 'SNAPSHOT_REQUIRED', reason });

export const workdirRace = (
  path: string,
  observed: WorkdirStat,
  current: WorkdirStat,
): TsgitError => new TsgitError({ code: 'WORKDIR_RACE', path, observed, current });

export const orderInvariantViolation = (previous: string, current: string): TsgitError =>
  new TsgitError({ code: 'ORDER_INVARIANT_VIOLATION', previous, current });

function renderBundleBadHeader(data: Extract<CommandError, { code: 'BUNDLE_BAD_HEADER' }>): string {
  switch (data.reason) {
    case 'not-a-bundle':
      return `'${data.path}' does not look like a v2 or v3 bundle file`;
    case 'malformed-header':
      return `unrecognized header: ${data.line} (${data.length})`;
    case 'unknown-capability':
      return `unknown capability '${data.capability}'`;
    case 'unknown-hash-algorithm':
      return `unrecognized bundle hash algorithm: ${data.algorithm}`;
  }
}

function formatPlaceholderDetail(
  data: Extract<TsgitErrorData, { readonly code: 'FORMAT_PLACEHOLDER_UNSUPPORTED' }>,
): string {
  return data.reason === 'unparsable'
    ? 'unable to parse --pretty format'
    : `${data.placeholder} is not supported by this command`;
}

/** A filter driver's exit status, when one ran. */
const exitSuffix = (exitCode: number | undefined): string =>
  exitCode === undefined ? '' : ` (exit ${exitCode})`;

// Only a negative zone can reach back before the epoch; git prints it with `%04d`, the sign counting toward the width.
const NEGATIVE_ZONE_DIGITS = 3;

const negativeZone = (zone: number): string =>
  `-${String(-zone).padStart(NEGATIVE_ZONE_DIGITS, '0')}`;

function timestampRangeDetail(
  data: Extract<TsgitErrorData, { readonly code: 'TIMESTAMP_OUT_OF_RANGE' }>,
): string {
  return data.reason === 'before-epoch'
    ? `Timestamp before Unix epoch: ${data.timestamp} ${negativeZone(data.zone)}`
    : `Timestamp too large for this system: ${data.timestamp}`;
}

/** git's two walk deaths: while limiting (no commit) or while walking a commit's parents. */
const fetchRefspecConflictMessage = ({
  reason,
  target,
  sources: [first, second],
}: Extract<CommandError, { code: 'FETCH_REFSPEC_CONFLICT' }>): string =>
  reason === 'cannot-fetch-both'
    ? `Cannot fetch both ${first} and ${second} to ${target}`
    : `${target} tracks both ${first} and ${second}`;

const rejectedUpdate = ({ name, rejection }: RejectedFetchUpdate): string =>
  `${name} (${rejection})`;

const pullNoMergeCandidatesMessage = (
  reason: Extract<CommandError, { code: 'PULL_NO_MERGE_CANDIDATES' }>['reason'],
  remote: string,
  ref: string | undefined,
): string => {
  if (reason === 'refspec-unmatched') {
    return 'There are no candidates for merging among the refs that you just fetched.';
  }
  if (reason === 'not-default-remote') {
    return `You asked to pull from the remote '${remote}', but did not specify a branch.`;
  }
  return `Your configuration specifies to merge with the ref '${ref}' from the remote, but no such ref was fetched.`;
};

const revisionWalkDetail = (commit: string | undefined): string =>
  commit === undefined
    ? 'revision walk setup failed'
    : `Failed to traverse parents of commit ${commit}`;

/** parse-options names a long option without its dashes, a switch by its letter. */
const unknownOptionDetail = (option: string): string =>
  option.startsWith('--')
    ? `unknown option \`${option.slice(2)}'`
    : `unknown switch \`${option.slice(1)}'`;

const eolLossDetail = (loss: 'crlf-to-lf' | 'lf-to-crlf', path: string): string =>
  loss === 'crlf-to-lf'
    ? `CRLF would be replaced by LF in ${path}`
    : `LF would be replaced by CRLF in ${path}`;

/** git names the first symlinked leading directory when one is at fault, else the path itself. */
const symlinkedSubmodulePathDetail = (path: string, component: string | undefined): string =>
  component === undefined
    ? `expected submodule path '${path}' not to be a symbolic link`
    : `expected '${component}' in submodule path '${path}' not to be a symbolic link`;

const hunkHeadingPatternDetail = ({
  pattern,
  reason,
}: Extract<TsgitErrorData, { code: 'INVALID_HUNK_HEADING_PATTERN' }>): string =>
  reason === 'syntax'
    ? `invalid regexp to look for hunk header: ${pattern}`
    : `last expression must not be negated: ${pattern}`;

const rebaseTodoFaultsDetail = (
  faults: ReadonlyArray<{ readonly line: number; readonly reason: string }>,
): string =>
  faults.length === 0
    ? 'no commits parsed'
    : faults.map((f) => `line ${f.line} (${f.reason})`).join(', ');

function extractDetail(data: TsgitErrorData): string {
  switch (data.code) {
    case 'INVALID_OBJECT_ID':
    case 'INVALID_FILE_MODE':
      return data.value;
    case 'INVALID_OBJECT_HEADER':
    case 'INVALID_TREE_ENTRY':
    case 'INVALID_COMMIT':
    case 'INVALID_TAG':
    case 'INVALID_IDENTITY':
    case 'INVALID_PACK_HEADER':
    case 'INVALID_PACK_INDEX':
    case 'INVALID_PACK_ENTRY':
    case 'INVALID_DELTA':
    case 'INVALID_MULTI_PACK_INDEX':
    case 'INVALID_PACK_REV_INDEX':
    case 'INVALID_PACK_BITMAP':
    case 'INVALID_CRUFT_MTIMES':
    case 'INVALID_PACK_INPUT':
    case 'INVALID_REF':
    case 'INVALID_PACKED_REFS':
    case 'INVALID_REFTABLE':
    case 'INVALID_INDEX_HEADER':
    case 'INVALID_INDEX_ENTRY':
    case 'INVALID_COMMIT_GRAPH_HEADER':
    case 'INVALID_COMMIT_GRAPH_CHUNK':
      return data.reason;
    case 'FILE_NOT_FOUND':
      return `file not found: ${basename(data.path)}`;
    case 'PATH_TOO_LONG':
      return `file name too long: ${basename(data.path)}`;
    case 'FILE_EXISTS':
      return `file already exists: ${basename(data.path)}`;
    case 'NOT_A_DIRECTORY':
      return `not a directory: ${basename(data.path)}`;
    case 'DIRECTORY_NOT_EMPTY':
      return `directory not empty: ${basename(data.path)}`;
    case 'PERMISSION_DENIED':
      return `permission denied: ${basename(data.path)}`;
    case 'UNSUPPORTED_OPERATION':
      return `unsupported operation: ${data.operation}: ${data.reason}`;
    case 'HASH_FAILED':
      return `hash computation failed: ${data.reason}`;
    case 'COMPRESS_FAILED':
      return `compression failed: ${data.reason}`;
    case 'DECOMPRESS_FAILED':
      return `decompression failed: ${data.reason}`;
    case 'HTTP_ERROR':
      return `HTTP ${data.statusCode}: ${data.reason}`;
    case 'NETWORK_ERROR':
      return `network error: ${data.reason}`;
    case 'INVALID_TREE_FOR_DIFF':
      return `invalid tree for diff: ${data.reason}`;
    case 'INVALID_DIFF_INPUT':
      return `invalid diff input: ${data.reason}`;
    case 'INVALID_HUNK_HEADING_PATTERN':
      return hunkHeadingPatternDetail(data);
    case 'INVALID_MERGE_TREE':
      return `invalid merge tree: ${data.reason}`;
    case 'INVALID_MERGE_INPUT':
      return `invalid merge input: ${data.reason}`;
    case 'OBJECT_NOT_FOUND':
      return `object not found: ${data.id}`;
    case 'OBJECT_HASH_MISMATCH':
      return `object hash mismatch: expected=${data.expected} actual=${data.actual}`;
    case 'UNEXPECTED_OBJECT_TYPE':
      return `unexpected object type: expected=${data.expected} actual=${data.actual} id=${data.id}`;
    case 'TREE_CYCLE_DETECTED':
      return `tree cycle detected: ${data.id}`;
    case 'BAD_TREE_OBJECT':
      return `bad tree object ${data.id}`;
    case 'LOOSE_OBJECT_CORRUPT':
      return `corrupt loose object ${data.id}`;
    case 'TREE_UNREADABLE':
      return `unable to read tree (${data.id})`;
    case 'TREE_ENTRY_TYPE_MISMATCH':
      return `entry '${data.entry}' in tree ${data.tree} has ${data.mode} mode, but is not a ${data.mode}`;
    case 'TREE_DEPTH_EXCEEDED':
      return `tree depth exceeded: ${data.depth}`;
    case 'TREE_ENTRY_LIMIT_EXCEEDED':
      return `tree entry limit exceeded: count=${data.count} limit=${data.limit}`;
    case 'OBJECT_TOO_LARGE':
      return `object too large: id=${data.id} size=${data.actualSize} limit=${data.limit}`;
    case 'REF_NOT_FOUND':
      return `ref not found: ${data.name}`;
    case 'REF_CHAIN_TOO_DEEP':
      return `ref chain too deep: depth=${data.depth} chain=${data.chain.join('->')}`;
    case 'REF_CYCLE_DETECTED':
      return `ref cycle detected: ${data.chain.join('->')}`;
    case 'REF_LOCKED':
      return `ref locked: ${data.name}`;
    case 'REF_UPDATE_CONFLICT':
      return `ref update conflict: name=${data.name} expected=${data.expected} actual=${data.actual}`;
    case 'REFTABLE_LOCKED':
      return `reftable stack locked: stack=${data.stack} ${data.reason}`;
    case 'INVALID_WALK_INPUT':
      return `invalid walk input: ${data.reason}`;
    case 'INVALID_COMMIT_NAME':
      return `not a valid commit name: ${data.name}`;
    case 'OPERATION_ABORTED':
      return 'operation aborted';
    case 'INVALID_PKT_LENGTH':
      return `invalid pkt-line length: ${data.value}`;
    case 'PKT_LENGTH_RESERVED':
      return `reserved pkt-line length: ${data.value}`;
    case 'PKT_TOO_LARGE':
      return `pkt-line too large: ${data.value} bytes (max 65520)`;
    case 'PKT_TRUNCATED':
      return `pkt-line truncated: ${data.remaining} bytes remaining`;
    case 'INVALID_BASE_URL':
      return `invalid base URL: ${data.reason}`;
    case 'MISSING_SERVICE_HEADER':
      return `missing service header: expected=${data.expected} actual=${data.actual}`;
    case 'MISSING_CAPABILITIES':
      return 'missing capabilities in advertisement';
    case 'INVALID_REF_LINE':
      return `invalid ref line: ${data.line}`;
    case 'DUPLICATE_REF':
      return `duplicate ref: ${data.name}`;
    case 'INVALID_SIDEBAND_CHANNEL':
      return `invalid sideband channel: ${data.channel}`;
    case 'SIDEBAND_FATAL':
      return `sideband fatal: ${data.message}`;
    case 'REMOTE_ERROR':
      return `remote error: ${data.message}`;
    case 'UNKNOWN_ACK_STATUS':
      return `unknown ack status: ${data.value}`;
    case 'INVALID_REPORT_STATUS':
      return `invalid report-status line: ${data.line}`;
    case 'EMPTY_WANTS':
      return 'upload-pack request has no wants';
    case 'EMPTY_RECEIVE_UPDATES':
      return 'receive-pack request has no updates';
    case 'TOO_MANY_ADVERTISED_REFS':
      return `advertised refs (${data.count}) exceed limit ${data.limit}`;
    case 'RESOURCE_LOCKED':
      return `${data.resource} locked: ${basename(data.path)}`;
    case 'PACK_TOO_LARGE':
      return `pack contains ${data.objectCount} objects, exceeds limit ${data.limit}`;
    case 'PACK_ARTIFACT_MISMATCH':
      return `existing pack artefact differs in contents: ${basename(data.path)}`;
    case 'SHALLOW_FILE_MALFORMED':
      return `bad shallow file at line ${data.lineNumber}: ${data.reason}`;
    case 'NOT_A_REPOSITORY':
      return `not a git repository: ${basename(data.path)}`;
    case 'NO_COMMIT_CHECKED_OUT':
      return `does not have a commit checked out: ${data.path}`;
    case 'GITFILE_TOO_LARGE':
      return `too large to be a .git file: '${data.path}'`;
    case 'GITFILE_NOT_A_REPOSITORY':
      return `gitfile does not point to a valid repository: ${data.path}`;
    case 'DUBIOUS_OWNERSHIP':
      return data.foreignPath === undefined
        ? `dubious ownership in repository at ${basename(data.path)}`
        : `dubious ownership in repository at ${basename(data.path)} (first foreign path: ${basename(data.foreignPath)})`;
    case 'IMPLICIT_BARE_REPOSITORY':
      return `cannot use implicit git directory: ${basename(data.gitDir)}`;
    case 'BARE_REPOSITORY':
      return `operation requires a working tree: ${data.operation}`;
    case 'WORK_TREE_REQUIRED':
      return `operation requires a working tree: ${data.operation}`;
    case 'WORK_TREE_CONFIG_INVALID':
      return `unable to set up work tree using invalid config: ${data.gitDir}`;
    case 'WORK_TREE_UNRESOLVABLE':
      return `cannot resolve work tree '${data.value}' from ${basename(data.gitDir)}`;
    case 'ALREADY_INITIALIZED':
      return `repository already exists: ${basename(data.path)}`;
    case 'REPOSITORY_FORMAT_VERSION_UNSUPPORTED':
      return `unsupported repository format version: ${data.version}`;
    case 'REPOSITORY_EXTENSIONS_UNSUPPORTED':
      return `unsupported repository extensions at format version ${data.version}: ${data.extensions.length} (first: ${data.extensions[0]})`;
    case 'REPOSITORY_EXTENSION_UNSUPPORTED':
      return `repository extension not supported: ${data.extension} = ${data.value}`;
    case 'WORKING_TREE_DIRTY':
      return `working tree has uncommitted changes: ${data.localChanges.length + data.untracked.length} files`;
    case 'PATHSPEC_NO_MATCH':
      return `pathspec did not match any files: ${data.pattern}`;
    case 'PATHSPEC_OUTSIDE_REPO':
      return `pathspec resolves outside repository: ${basename(data.path)}`;
    case 'PATHSPEC_BEYOND_SYMLINK':
      return `pathspec is beyond a symbolic link: ${basename(data.path)}`;
    case 'INVALID_PATH':
      return `invalid path: ${basename(data.path)}`;
    case 'NOTHING_TO_COMMIT':
      return 'nothing to commit (use allowEmpty: true to commit anyway)';
    case 'EMPTY_COMMIT_MESSAGE':
      return 'commit message is empty (use allowEmptyMessage: true to commit anyway)';
    case 'AUTHOR_UNCONFIGURED':
      return 'author identity not configured (set ctx.config.user or pass author/committer)';
    case 'BRANCH_EXISTS':
      return `branch already exists: ${data.name}`;
    case 'BRANCH_NOT_FOUND':
      return `branch not found: ${data.name}`;
    case 'BRANCH_NOT_FULLY_MERGED':
      return `branch is not fully merged: ${data.name}`;
    case 'TAG_EXISTS':
      return `tag already exists: ${data.name}`;
    case 'TAG_NOT_FOUND':
      return `tag not found: ${data.name}`;
    case 'INVALID_URL':
      return `invalid URL: ${data.reason}`;
    case 'BLOCKED_HOST':
      return `host blocked: ${data.host} (${data.reason})`;
    case 'TOO_MANY_REDIRECTS':
      return `too many redirects: ${data.count}`;
    case 'UNSUPPORTED_SCHEME':
      return `unsupported URL scheme: ${data.scheme}`;
    case 'TARGET_DIRECTORY_NOT_EMPTY':
      return `target directory is not empty: ${basename(data.path)}`;
    case 'REMOTE_ADVERTISES_NO_REFS':
      return 'remote advertised no refs';
    case 'OCTOPUS_MERGE_FAILED':
      return `Merge with strategy octopus failed: ${data.reason} at ${data.head}`;
    case 'UNRELATED_HISTORIES':
      return 'refusing to merge unrelated histories';
    case 'PUSH_MULTIPLE_UPSTREAMS':
      return `current branch ${data.branch} has multiple upstream branches, refusing to push`;
    case 'FAST_FORWARD_MULTIPLE_BRANCHES':
      return 'cannot fast-forward to multiple branches';
    case 'PULL_REBASE_MULTIPLE_BRANCHES':
      return 'cannot rebase onto multiple branches';
    case 'PULL_EMPTY_HEAD_MULTIPLE_BRANCHES':
      return 'cannot merge multiple branches into empty head';
    case 'PULL_REBASE_UNBORN_INDEX':
      return 'updating an unborn branch with changes added to the index';
    case 'PULL_DIVERGENT_BRANCHES':
      return 'need to specify how to reconcile divergent branches';
    case 'NON_FAST_FORWARD':
      return `non-fast-forward update for ${data.ref}: local=${data.local} remote=${data.remote}`;
    case 'PUSH_REJECTED':
      return `push rejected for ${data.ref}: ${data.reason}`;
    case 'MERGE_HAS_CONFLICTS':
      return `merge has unresolved conflicts: ${data.count} files`;
    case 'CHECKOUT_OVERWRITE_DIRTY':
      return `checkout would overwrite uncommitted changes: ${data.localChanges.length + data.untracked.length} files`;
    case 'REVPARSE_AMBIGUOUS':
      return `revision expression "${data.expression}" is ambiguous (${data.candidates.length} candidates)`;
    case 'REVPARSE_UNRESOLVED':
      return `cannot resolve revision: ${data.expression}`;
    case 'REVISION_WALK_FAILED':
      return revisionWalkDetail(data.commit);
    case 'COMMIT_LOOKUP_FAILED':
      return `could not find commit ${data.id}`;
    case 'COMMIT_PARSE_FAILED':
      return `could not parse commit ${data.id}`;
    case 'PATH_NOT_IN_TREE':
      return `path '${data.path}' does not exist in '${data.rev}'`;
    case 'WORKTREE_FILE_ABSENT':
      return `cannot read working-tree file '${data.path}'`;
    case 'EMPTY_PATHSPEC':
      return 'pathspec is empty (use "." to mean "all paths")';
    case 'OPERATION_IN_PROGRESS':
      return `${data.operation} in progress; complete or abort it before running this command`;
    case 'NO_OPERATION_IN_PROGRESS':
      return `no ${data.operation} in progress`;
    case 'NOTHING_TO_SKIP':
      return `there is nothing to skip; the stopped ${data.operation} step is already committed`;
    case 'MAX_REFSPECS_EXCEEDED':
      return `${data.count} refspecs exceeds limit ${data.limit}`;
    case 'REMOTE_NOT_CONFIGURED':
      return `remote not configured: ${data.remote}`;
    case 'NO_UPSTREAM_CONFIGURED':
      return `no upstream configured for ${data.branch}`;
    case 'BRANCH_MARK_UNRESOLVED':
      return `branch mark unresolved: ${data.reason}`;
    case 'REBASE_REVISION_INVALID':
      return `rebase revision invalid: ${data.reason} ${data.revision}`;
    case 'REMOTE_EXISTS':
      return `remote already exists: ${data.remote}`;
    case 'REMOTE_NAME_INVALID':
      return `invalid remote name "${data.name}": ${data.reason}`;
    case 'NO_PROMISOR_REMOTE':
      return 'no promisor remote configured; this repository is not a partial clone';
    case 'REFSPEC_INVALID':
      return `invalid refspec "${data.raw}": ${data.reason}`;
    case 'INVALID_OPTION':
      return `invalid option: ${data.option} — ${data.reason}`;
    case 'REPOSITORY_DISPOSED':
      return 'repository has been disposed; create a new one with openRepository()';
    case 'ADAPTER_UNAVAILABLE':
      return `adapter unavailable for runtime ${data.runtime}: ${data.reason}`;
    case 'OBJECT_FORMAT_CONFLICT':
      return `object format conflict: ${data.source} requested ${data.requested} but ${data.declared} was declared`;
    case 'WORKING_TREE_FILE_TOO_LARGE':
      return `working-tree file too large: ${basename(data.path)} size=${data.size} limit=${data.limit}`;
    case 'GITIGNORE_FILE_TOO_LARGE':
      return `.gitignore too large: ${basename(data.path)} size=${data.size} limit=${data.limit}`;
    case 'GITATTRIBUTES_FILE_TOO_LARGE':
      return `.gitattributes too large: ${basename(data.path)} size=${data.size} limit=${data.limit}`;
    case 'SPARSE_PATTERN_FILE_TOO_LARGE':
      return `sparse-checkout file too large: ${basename(data.path)} size=${data.size} limit=${data.limit}`;
    case 'SPARSE_DIRECTORY_INVALID':
      return `invalid sparse directory "${sanitizeForDisplay(data.directory)}": ${data.reason}`;
    case 'SPARSE_PATTERNS_UNUSABLE':
      return `existing sparse-checkout patterns are ${data.reason}`;
    case 'INVALID_REFLOG_ENTRY':
      return `invalid reflog entry: ${data.reason}`;
    case 'REFLOG_NOT_FOUND':
      return `reflog not found: ${data.ref}`;
    case 'REFLOG_ENTRY_OUT_OF_RANGE':
      return `reflog entry out of range: ref=${data.ref} requested=${data.requested} available=${data.available}`;
    case 'HOOK_FAILED':
      return `hook ${data.hook} failed with exit code ${data.exitCode}`;
    case 'CLEAN_FILTER_FAILED':
      return `clean filter '${data.filter}' failed for ${basename(data.path)}${exitSuffix(data.exitCode)}`;
    case 'EOL_ROUND_TRIP_UNSAFE':
      return eolLossDetail(data.loss, data.path);
    case 'FILTER_UNSUPPORTED_CAPABILITY':
      return `subprocess '${data.command}' requested unsupported capability '${data.capability}'`;
    case 'SMUDGE_FILTER_FAILED':
      return `smudge filter '${data.filter}' failed for ${basename(data.path)}${exitSuffix(data.exitCode)}`;
    case 'UPSTREAM_NOT_BRANCH':
      return `cannot set up tracking information; starting point '${data.startPoint}' is not a branch`;
    case 'UPSTREAM_MISSING':
      return `the requested upstream branch '${data.startPoint}' does not exist`;
    case 'CHECKOUT_DETACH_PATH_ARGUMENT':
      return `git checkout: --detach does not take a path argument '${data.argument}'`;
    case 'TRACKING_AMBIGUOUS':
      return `not tracking: ambiguous information for ref '${data.ref}'`;
    case 'CHECKOUT_REMOTE_BRANCH_AMBIGUOUS':
      return `'${data.name}' matched multiple (${data.remotes.length}) remote tracking branches`;
    case 'CHECKOUT_PATH_OR_TRACKING_BRANCH':
      return `'${data.name}' could be both a local file and a tracking branch.`;
    case 'TRACKING_INHERIT_REBASE_MULTIPLE':
      return 'cannot inherit upstream tracking configuration of multiple refs when rebasing is requested';
    case 'TEXTCONV_FAILED':
      return `textconv command '${data.command}' failed${exitSuffix(data.exitCode)}`;
    case 'INVALID_FILTER_SPEC':
      return `invalid object filter "${data.spec}": ${data.reason}`;
    case 'REMOTE_FILTER_UNSUPPORTED':
      return 'remote does not support partial-clone object filtering';
    case 'UNEXPECTED_V2_SECTION':
      return `unexpected v2 section: ${data.section}`;
    case 'V2_COMMAND_UNSUPPORTED':
      return `unsupported v2 command or capability: ${data.command}`;
    case 'TOO_MANY_SECTION_ENTRIES':
      return `v2 section "${data.section}" entries (${data.count}) exceed limit ${data.limit}`;
    case 'UNSUPPORTED_OBJECT_FORMAT':
      return data.local === undefined
        ? `unsupported object format: ${data.format}`
        : `mismatched algorithms: client ${data.local}; server ${data.format}`;
    case 'PUSH_OBJECT_FORMAT_UNSUPPORTED':
      return `the receiving end does not support this repository's hash algorithm: local ${data.local}, remote ${data.remote}`;
    case 'SNAPSHOT_REQUIRED':
      return `snapshot required: ${data.reason}`;
    case 'WORKDIR_RACE':
      return `working-tree changed under us at ${basename(data.path)} (observed mtime=${data.observed.mtimeMs} size=${data.observed.size}, current mtime=${data.current.mtimeMs} size=${data.current.size})`;
    case 'ORDER_INVARIANT_VIOLATION':
      return `row order broken: ${data.previous} followed by ${data.current}`;
    case 'CONFIG_KEY_INVALID':
      return data.position === undefined
        ? `invalid config key "${data.key}": ${data.reason}`
        : `invalid config key "${data.key}": ${data.reason} at position ${data.position}`;
    case 'CONFIG_VALUE_INVALID':
      return `invalid config value for "${data.key}": ${data.reason} at position ${data.position}`;
    case 'CONFIG_PARSE_ERROR':
      return data.source === undefined
        ? `bad config line ${data.line}`
        : `bad config line ${data.line} in file ${data.source}`;
    case 'CONFIG_MISSING_VALUE':
      return `missing value for '${data.key}' in file '${data.source}' at line ${data.line}`;
    case 'CONFIG_NEGATIVE_LENGTH':
      return `${data.key}: negative length ${data.value}`;
    case 'CONFIG_UNKNOWN_VALUE':
      return `unknown value for config '${data.key}': ${data.value}`;
    case 'INCOMPATIBLE_OPTIONS':
      return `options '${data.options[0]}' and '${data.options[1]}' cannot be used together`;
    case 'UNKNOWN_MERGE_STRATEGY':
      return `Could not find merge strategy '${data.strategy}'. Available strategies are: ${data.available.join(' ')}.`;
    case 'UNKNOWN_OPTION':
      return unknownOptionDetail(data.option);
    case 'AMBIGUOUS_OPTION':
      return `ambiguous option: ${data.option.slice(2)} (could be ${data.candidates[0]} or ${data.candidates[1]})`;
    case 'BAD_BRANCH_MERGE_OPTIONS':
      return `Bad branch.${data.branch}.mergeoptions string: ${data.reason}`;
    case 'UNKNOWN_STRATEGY_OPTION':
      return `unknown strategy option: -X${data.option}`;
    case 'MERGE_STRATEGY_FAILED':
      return `Merge with strategy ${data.strategy} failed.`;
    case 'NO_MERGE_STRATEGY_HANDLED':
      return 'No merge strategy handled the merge.';
    case 'MERGE_DRIVER_MISSING_COMMAND':
      return `custom merge driver ${data.name} lacks command line.`;
    case 'CONFIG_BAD_NUMERIC_VALUE':
      return `bad numeric config value '${data.value}' for '${data.key}' in file ${data.source}: ${data.reason}`;
    case 'ENV_BAD_BOOLEAN_VALUE':
      return `bad boolean environment value '${data.value}' for '${data.variable}'`;
    case 'CONFIG_BAD_BOOLEAN_VALUE':
      return `bad boolean config value '${data.value}' for '${data.key}' in file ${data.source}`;
    case 'CONFIG_BAD_BOOLEAN_LITERAL':
      return `invalid value for '${data.key}' in file ${data.source}`;
    case 'CONFIG_BAD_DATE_VALUE':
      return data.key === undefined
        ? `bad date config value '${data.value}'`
        : `bad date config value '${data.value}' for '${data.key}' in file ${data.source} at line ${data.line}`;
    case 'EMPTY_COMMIT_SET':
      return 'empty commit set passed';
    case 'CANNOT_PICK_NON_COMMIT':
      return `${data.revision}: can't cherry-pick a ${data.type}`;
    case 'BAD_OBJECT':
      return `bad object ${data.revision}`;
    case 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB':
      return `${data.revision} is neither a commit nor blob`;
    case 'BLAME_NON_COMMIT':
      return `Non commit ${data.revision}?`;
    case 'CHECKOUT_NON_COMMIT':
      return `Cannot switch branch to a non-commit '${data.revision}'`;
    case 'CHECKOUT_START_POINT_NOT_COMMIT':
      return `'${data.revision}' is not a commit and a branch '${data.branch}' cannot be created from it`;
    case 'CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM':
      return `unknown fetch negotiation algorithm '${data.value}'`;
    case 'CONFIG_INVALID_ENUM_VALUE':
      return `invalid value for '${data.key}': '${data.value}' in file ${data.source} at line ${data.line}`;
    case 'FSCK_UNKNOWN_MSG_ID':
      return `unhandled fsck message id: ${data.msgId} in file ${data.source} at line ${data.line}`;
    case 'FSCK_CANNOT_DEMOTE':
      return `cannot demote ${data.msgId} to ${data.severity} in file ${data.source} at line ${data.line}`;
    case 'FSCK_SKIP_LIST_UNREADABLE':
      return `could not open object name list: ${data.path} (${data.reason})`;
    case 'FSCK_SKIP_LIST_INVALID_NAME':
      return `invalid object name: ${data.name} in file ${data.path} at line ${data.line}`;
    case 'CONFIG_BAD_ZLIB_LEVEL':
      return `bad zlib compression level ${data.level}`;
    case 'CONFIG_INVALID_FILE':
      return `invalid section name '${data.sectionName}' in config file ${data.source}`;
    case 'CONFIG_MULTIPLE_VALUES':
      return data.scope === undefined
        ? `config key "${data.key}" has ${data.count} values (${data.requested} requires single)`
        : `config key "${data.key}" has ${data.count} values in scope ${data.scope} (${data.requested} requires single)`;
    case 'CONFIG_SECTION_NOT_FOUND':
      return `config section not found in scope ${data.scope}: ${data.name}`;
    case 'CONFIG_SCOPE_NOT_AVAILABLE':
      return `config scope not available: ${data.scope} (${data.reason})`;
    case 'CONFIG_SYSTEM_PATH_UNRESOLVED':
      return 'config system path could not be resolved on this platform';
    case 'MV_SOURCE_NOT_TRACKED':
      return `not under version control, source=${data.source}, destination=${data.destination}`;
    case 'MV_BAD_SOURCE':
      return `bad source, source=${data.source}, destination=${data.destination}`;
    case 'MV_SOURCE_CONFLICTED':
      return `conflicted, source=${data.source}, destination=${data.destination}`;
    case 'MV_DESTINATION_EXISTS':
      return `destination exists, source=${data.source}, destination=${data.destination}`;
    case 'MV_INTO_SELF':
      return `can not move directory into itself, source=${data.source}, destination=${data.destination}`;
    case 'MV_DESTINATION_NOT_DIRECTORY':
      return `destination '${data.destination}' is not a directory, source=${data.source}`;
    case 'MV_DESTINATION_DIRECTORY_MISSING':
      return `destination directory does not exist, source=${data.source}, destination=${data.destination}`;
    case 'MV_DESTINATION_BEYOND_SYMLINK':
      return `destination is beyond a symbolic link, source=${data.source}, destination=${data.destination}`;
    case 'MV_SOURCE_DIRECTORY_EMPTY':
      return `source directory is empty, source=${data.source}, destination=${data.destination}`;
    case 'MV_MULTIPLE_SOURCES_SAME_TARGET':
      return `multiple sources for the same target, source=${data.source}, destination=${data.destination}`;
    case 'MV_OVERLAPPING_SOURCES':
      return `cannot move both '${data.child}' and its parent directory '${data.parent}'`;
    case 'RM_STAGED_CHANGES':
      return `cannot remove ${data.paths.length} file(s) with changes staged in the index (use --cached to keep the file, or -f to force removal)`;
    case 'RM_LOCAL_MODIFICATIONS':
      return `cannot remove ${data.paths.length} file(s) with local modifications (use --cached to keep the file, or -f to force removal)`;
    case 'RM_RECURSIVE_WITHOUT_R':
      return `not removing '${data.pattern}' recursively without -r`;
    case 'RM_STAGED_AND_LOCAL_CHANGES':
      return `cannot remove ${data.paths.length} file(s) with staged content different from both the file and HEAD (use -f to force removal)`;
    case 'NO_INITIAL_COMMIT':
      return 'you do not have the initial commit yet';
    case 'STASH_NOT_FOUND':
      return `stash@{${data.index}} is not a valid stash reference (stack size ${data.stackSize})`;
    case 'STASH_APPLY_WOULD_OVERWRITE':
      return `cannot apply stash: ${data.paths.length} local change(s) would be overwritten`;
    case 'STASH_UNTRACKED_NOT_RESTORED':
      return 'could not restore untracked files from stash';
    case 'STASH_INDEX_CONFLICT':
      return `cannot apply stash: conflicts in index (${data.paths.length} path(s)); try without restoreIndex`;
    case 'AMBIGUOUS_OID_PREFIX':
      return `short object id ${data.prefix} is ambiguous (${data.candidates.length} candidates)`;
    case 'INVALID_SEQUENCER_TODO':
      return `invalid sequencer todo: ${data.reason}`;
    case 'REBASE_TODO_INVALID':
      return `invalid rebase todo: ${rebaseTodoFaultsDetail(data.faults)}`;
    case 'CHERRY_PICK_MERGE_NO_MAINLINE':
    case 'REVERT_MERGE_NO_MAINLINE':
      return `commit ${data.commit} is a merge but no -m option was given`;
    case 'NO_NAMES':
      return `no names found, cannot describe ${data.oid}`;
    case 'NO_ANNOTATED_NAMES':
      return `no annotated tags can describe ${data.oid}; try tags: true`;
    case 'NO_REACHABLE_NAMES':
      return `no tags can describe ${data.oid}`;
    case 'NO_EXACT_MATCH':
      return `no tag exactly matches ${data.oid}`;
    case 'CANNOT_DESCRIBE':
      return `cannot describe ${data.oid}`;
    case 'RELATIVE_URL_UNRESOLVABLE':
      return `cannot strip one component off url '${data.url}'`;
    case 'SUBMODULE_HAS_MODIFICATIONS':
      return `submodule work tree '${data.path}' contains local modifications`;
    case 'SUBMODULE_PATH_EXISTS':
      return `'${data.path}' already exists in the index`;
    case 'SUBMODULE_PATH_IS_SYMLINK':
      return symlinkedSubmodulePathDetail(data.path, data.component);
    case 'SUBMODULE_NAME_NOT_FOUND':
      return `could not lookup name for submodule '${data.path}'`;
    case 'GITMODULES_NOT_STAGED':
      return 'please stage your changes to .gitmodules or stash them to proceed';
    case 'GITMODULES_UNMERGED':
      return 'Cannot change unmerged .gitmodules, resolve merge conflicts first';
    case 'SUBMODULE_GIT_DIR_NESTED':
      return `submodule git dir '.git/modules/${data.name}' is inside git dir '.git/modules/${data.inside}'`;
    case 'SUBMODULE_HAS_WORKTREES':
      return `relocate_gitdir for submodule '${data.path}' with more than one worktree not supported`;
    case 'SUBMODULE_OBJECT_FORMAT_MISMATCH':
      return `cannot add a submodule of a different hash algorithm: local ${data.local}, remote ${data.remote}`;
    case 'WORKTREE_PATH_EXISTS':
      return `'${data.path}' already exists`;
    case 'BRANCH_CHECKED_OUT':
      return `'${data.branch}' is already used by worktree at '${data.path}'`;
    case 'WORKTREE_LOCKED':
      return `working tree '${data.path}' is locked`;
    case 'WORKTREE_DIRTY':
      return `'${data.path}' contains modified or untracked files, use --force to delete it`;
    case 'NOT_A_WORKTREE':
      return `'${data.path}' is not a working tree`;
    case 'GITFILE_INVALID_FORMAT':
      return `invalid gitfile format: ${data.path}`;
    case 'GITFILE_NO_PATH':
      return `no path in gitfile: ${data.path}`;
    case 'BUNDLE_EMPTY':
      return `refusing to create empty bundle: ${data.reason}`;
    case 'INVALID_SYMMETRIC_RANGE':
      return `invalid symmetric difference expression ${data.expression}`;
    case 'INVALID_REVISION_RANGE':
      return `invalid revision range ${data.expression}`;
    case 'NEED_TWO_COMMIT_RANGES':
      return `need two commit ranges: ${data.expression} is not one`;
    case 'BUNDLE_READ_FAILED':
      return `could not open '${data.path}'`;
    case 'BUNDLE_BAD_HEADER':
      return renderBundleBadHeader(data);
    case 'BUNDLE_UNSUPPORTED_VERSION':
      return `unsupported bundle version ${data.version} for serialization`;
    case 'BUNDLE_PREREQUISITE_NOT_COMMIT':
      return `boundary object ${data.oid} is not a commit (got ${data.objectType})`;
    case 'BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH':
      return `missing mapping of ${data.oid} to ${data.localAlgorithm}`;
    case 'NOTES_ALREADY_EXIST':
      return `Cannot add notes. Found existing notes for object ${data.object}. Use '-f' to overwrite existing notes`;
    case 'NOTES_OBJECT_HAS_NONE':
      return `Object ${data.object} has no note`;
    case 'NOTES_REF_OUTSIDE':
      return `refusing to use notes ref ${data.ref} (outside of refs/notes/)`;
    case 'SIGNING_FAILED':
      return `gpg failed to sign the data (${data.reason}${data.format !== undefined ? `, format=${data.format}` : ''})`;
    case 'SIGNED_PUSH_UNSUPPORTED':
      return 'the receiving end does not support --signed push';
    case 'ATOMIC_PUSH_UNSUPPORTED':
      return 'the receiving end does not support --atomic push';
    case 'PUSH_REFSPEC_UNMATCHED':
    case 'PUSH_SRC_REFSPEC_UNMATCHED':
    case 'PUSH_NO_REFS_IN_COMMON':
      return `failed to push some refs to '${data.url}'`;
    case 'REMOTE_REF_NOT_FOUND':
      return `couldn't find remote ref ${data.ref}`;
    case 'FETCH_REFSPEC_CONFLICT':
      return fetchRefspecConflictMessage(data);
    case 'FETCH_INTO_CHECKED_OUT_BRANCH':
      return `refusing to fetch into branch '${data.branch}' checked out at '${data.path}'`;
    case 'FETCH_REJECTED':
      return `fetch from ${data.remote} rejected ${data.rejected.map(rejectedUpdate).join(', ')}`;
    case 'PULL_NO_MERGE_CANDIDATES':
      return pullNoMergeCandidatesMessage(data.reason, data.remote, data.ref);
    case 'PUSH_DETACHED_NO_REFSPEC':
      return 'you are not currently on a branch';
    case 'PUSH_DEFAULT_NOTHING':
      return 'you didn\'t specify any refspecs to push, and push.default is "nothing"';
    case 'PUSH_REMOTE_NOT_UPSTREAM':
      return `you are pushing to remote '${data.remote}', which is not the upstream of your current branch '${data.branch}'`;
    case 'PUSH_UPSTREAM_NAME_MISMATCH':
      return 'the upstream branch of your current branch does not match the name of your current branch';
    case 'INVALID_PUSH_DEFAULT':
      return `bad config variable 'push.default' in file '${data.source}' at line ${data.line}`;
    case 'GREP_LINE_TOO_LONG':
      return `grep line too long to decode: ${data.length} bytes exceeds the ${data.limit}-byte limit`;
    case 'FORMAT_PLACEHOLDER_UNSUPPORTED':
      return formatPlaceholderDetail(data);
    case 'TIMESTAMP_OUT_OF_RANGE':
      return timestampRangeDetail(data);
    default: {
      const _exhaustive: never = data;
      return String(_exhaustive);
    }
  }
}
