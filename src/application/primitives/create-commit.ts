import { repairedCommitData } from '../../domain/objects/commit-text.js';
import {
  type Commit,
  type CommitData,
  type ExtraHeader,
  type HashConfig,
  invalidCommit,
  type ObjectId,
  serializeIdentity,
} from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import type { CreateCommitInput } from './types.js';
import {
  exceedsMaxCommitMessageBytes,
  hasHeaderInjectionChars,
  hasSignatureInjectionChars,
  isInvalidExtraHeaderKey,
  isMalformedParentOid,
  messageContainsNul,
  REASON_EXTRA_HEADER_INJECTION,
  REASON_EXTRA_HEADER_KEY_INVALID,
  REASON_GPG_SIGNATURE_INJECTION,
  REASON_MESSAGE_CONTAINS_NUL,
  REASON_MESSAGE_EXCEEDS_MAX,
  REASON_PARENT_INVALID,
} from './validators.js';
import { writeObject } from './write-object.js';

const NOT_UTF8_WARNING = [
  'Warning: commit message did not conform to UTF-8.',
  'You may want to amend it after fixing the message, or set the config',
  'variable i18n.commitEncoding to the encoding your project uses.',
].join('\n');

/** `ObjectId` is a branded string, so a bad upstream cast could smuggle any
 *  value into a `parent <x>` header — this is the last gate before bytes.
 *  Width is checked against the repository hash: a foreign-width oid is
 *  well-formed hex but a permanently unresolvable link in this repo. */
function assertWellFormedParents(parents: ReadonlyArray<ObjectId>, config: HashConfig): void {
  for (const parent of parents) {
    if (isMalformedParentOid(parent, config)) {
      throw invalidCommit(REASON_PARENT_INVALID);
    }
  }
}

function assertExtraHeaders(headers: ReadonlyArray<ExtraHeader>): void {
  for (const header of headers) {
    if (isInvalidExtraHeaderKey(header.key)) {
      throw invalidCommit(REASON_EXTRA_HEADER_KEY_INVALID);
    }
    if (hasHeaderInjectionChars(header.value)) {
      throw invalidCommit(REASON_EXTRA_HEADER_INJECTION);
    }
  }
}

function assertCommitInput(ctx: Context, input: CreateCommitInput): void {
  assertWellFormedParents(input.parents, ctx.hashConfig);
  if (messageContainsNul(input.message)) {
    throw invalidCommit(REASON_MESSAGE_CONTAINS_NUL);
  }
  if (exceedsMaxCommitMessageBytes(input.message)) {
    throw invalidCommit(REASON_MESSAGE_EXCEEDS_MAX);
  }
  // gpgSignature uses the narrower predicate (NUL only) — git stores lone CRs
  // left in the armor, and a genuine armor block legitimately contains a blank
  // line and a trailing LF. extraHeaders values keep the broader guard since
  // they have no such structural exception.
  if (input.gpgSignature !== undefined && hasSignatureInjectionChars(input.gpgSignature)) {
    throw invalidCommit(REASON_GPG_SIGNATURE_INJECTION);
  }
  assertExtraHeaders(input.extraHeaders ?? []);
  // Validate author / committer by roundtripping through serializeIdentity
  // (which rejects control characters per Step 0(a)).
  serializeIdentity(input.author);
  serializeIdentity(input.committer);
}

export async function createCommit(ctx: Context, input: CreateCommitInput): Promise<ObjectId> {
  assertCommitInput(ctx, input);
  return writeCommit(ctx, input, input.extraHeaders ?? []);
}

/**
 * git's `commit_tree_extended` with headers copied verbatim from objects
 * already stored — a merge's `mergetag` headers (`append_merge_tag_headers`),
 * an amend's carried headers (`read_commit_extra_headers`) — not caller
 * input, so the header-value guard does not apply to them.
 */
export async function createCommitWithStoredHeaders(
  ctx: Context,
  input: CreateCommitInput,
  storedHeaders: ReadonlyArray<ExtraHeader>,
): Promise<ObjectId> {
  assertCommitInput(ctx, input);
  return writeCommit(ctx, input, [...(input.extraHeaders ?? []), ...storedHeaders]);
}

function writeCommit(
  ctx: Context,
  input: CreateCommitInput,
  extraHeaders: ReadonlyArray<ExtraHeader>,
): Promise<ObjectId> {
  const data: CommitData = {
    tree: input.tree,
    parents: input.parents,
    author: input.author,
    committer: input.committer,
    message: input.message,
    // Stryker disable next-line ConditionalExpression: equivalent — when gpgSignature is undefined, spreading `{ gpgSignature: undefined }` vs `{}` is invisible to serializeCommitContent (it skips undefined gpgsig), so the written object id is identical
    ...(input.gpgSignature !== undefined ? { gpgSignature: input.gpgSignature } : {}),
    extraHeaders,
  };
  const commit: Commit = {
    type: 'commit',
    id: '' as ObjectId,
    data: repairedWithWarning(ctx, data),
  };
  return writeObject(ctx, commit);
}

/** The data git stores, warning as git does when it had to change the text. */
function repairedWithWarning(ctx: Context, data: CommitData): CommitData {
  const repaired = repairedCommitData(data);
  if (repaired !== data) ctx.logger?.warn?.(NOT_UTF8_WARNING);
  return repaired;
}
