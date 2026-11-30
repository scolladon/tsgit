import { carriedCacheTreeOf } from '../../domain/git-index/cache-tree-update.js';
import { nothingToCommit } from '../../domain/index.js';
import type { CommitData } from '../../domain/objects/commit.js';
import { subjectLine } from '../../domain/objects/commit-message.js';
import type { AuthorIdentity, ObjectId } from '../../domain/objects/index.js';
import { zeroOid } from '../../domain/objects/index.js';
import type { RefName } from '../../domain/objects/object-id.js';
import {
  commitCherryPickReflog,
  commitInitialReflog,
  commitMergeReflog,
  commitRebaseReflog,
  commitReflog,
} from '../../domain/reflog/reflog-messages.js';
import {
  CHERRY_PICK,
  MERGE,
  type PendingOperation,
  REBASE,
  REVERT,
} from '../../domain/sequencer/operation-labels.js';
import type { Context } from '../../ports/context.js';
import type { ParsedConfig } from '../primitives/config-read.js';
import { readConfig } from '../primitives/config-read.js';
import { createCommit } from '../primitives/create-commit.js';
import {
  assertValidBooleanConfig,
  assertValidPromisorRemoteConfig,
} from '../primitives/internal/boolean-config-guard.js';
import { assertOperationalRepositoryWithDiffConfig } from '../primitives/internal/diff-config-gate.js';
import { updateCacheTree } from '../primitives/internal/update-cache-tree.js';
import { assertNoValuelessConfig } from '../primitives/internal/valueless-config-guard.js';
import { reduceHeads } from '../primitives/merge-base.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { getRefStore } from '../primitives/ref-store.js';
import { resolveRef } from '../primitives/resolve-ref.js';
import { runInformationalHook } from '../primitives/run-hook.js';
import { updateRef } from '../primitives/update-ref.js';
import { removeCommittedState } from './internal/branch-state.js';
import { readCherryPickHead } from './internal/cherry-pick-state.js';
import {
  applyCommitMessageHooks,
  type PrepareCommitMsgSource,
  runPreCommitHook,
} from './internal/commit-hooks.js';
import {
  resolveAuthor,
  resolveCommitter,
  sanitizeMessage,
  stripComments,
} from './internal/commit-message.js';
import { readCommitData } from './internal/history-rewrite.js';
import {
  readMergeHeads,
  readMergeMsg,
  readSquashMsg,
  readsNoFastForward,
} from './internal/merge-state.js';
import { readRebaseHead, rebaseInProgress } from './internal/rebase-state.js';
import { assertNoPendingOperation, readHeadRaw } from './internal/repo-state.js';
import { readRevertHead } from './internal/revert-state.js';
import { signCommitData } from './internal/sign-request.js';
import { rejectUnmergedIndex } from './internal/unmerged-index.js';
import { writeIndexCacheTree } from './internal/write-index-cache-tree.js';
import { applyMergeAutostash } from './stash.js';

export interface CommitOptions {
  readonly message: string;
  readonly author?: AuthorIdentity;
  readonly committer?: AuthorIdentity;
  readonly allowEmpty?: boolean;
  readonly allowEmptyMessage?: boolean;
  /** Skip the `pre-commit` and `commit-msg` hooks (git's `--no-verify`). */
  readonly noVerify?: boolean;
  /**
   * Sign the commit (git's `-S`). Tri-state against `commit.gpgsign`: an
   * explicit `true`/`false` here always wins; leaving it `undefined` falls
   * back to `commit.gpgsign` from config.
   */
  readonly sign?: boolean;
  /** Signing key/identity override (git's `-S<keyid>`); falls back to `user.signingKey`. */
  readonly signKey?: string;
}

export interface CommitResult {
  readonly id: ObjectId;
  readonly tree: ObjectId;
  readonly branch: RefName | undefined;
  readonly parents: ReadonlyArray<ObjectId>;
}

/**
 * Create a new commit from the current index. Takes the index lock, updates the
 * index's `TREE` cache and writes the index back when that changed it, builds the
 * commit object from the resulting tree, and updates HEAD's target ref (or detached
 * HEAD itself). Resolves author/committer from options or `.git/config` `[user]`.
 * Intent-to-add entries are left out of the tree.
 *
 * Throws `RESOURCE_LOCKED` when the index is locked and `MERGE_HAS_CONFLICTS` for
 * an unmerged index. The remaining refusals fire after the index write, so the
 * updated `TREE` stays: `NOTHING_TO_COMMIT` when the new tree matches the parent's
 * tree and `allowEmpty` is not set; `EMPTY_COMMIT_MESSAGE` when the message is
 * blank and `allowEmptyMessage` is not set.
 */
export const commit = async (ctx: Context, opts: CommitOptions): Promise<CommitResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'status',
    workTree: 'commit',
    settingsFirst: true,
  });
  // git refuses a malformed commit.gpgSign before hooks run, before the tree is
  // written, and before the nothing-to-commit check — mirror that ordering.
  await assertValidBooleanConfig(ctx, 'commit', undefined, ['gpgsign']);
  // Promisor-remote guard (see assertValidPromisorRemoteConfig) — loaded up front.
  await assertValidPromisorRemoteConfig(ctx);
  // Resolving a conflicted merge / cherry-pick / revert IS the legitimate way to
  // clear its marker — skip that marker's check. A stopped rebase never blocks:
  // git commits on top of it and `rebase --continue` picks up from the new HEAD.
  // A cherry-pick / revert resolution stays single-parent (no MERGE_HEAD).
  const markers = await readPendingMarkers(ctx);
  const { mergeHead, cherryPickHead, revertHead } = markers;
  await assertNoPendingOperation(ctx, { except: allowedPendingOf(markers) });
  const noVerify = opts.noVerify ?? false;
  // git's order: the index is updated and written (prepare_index) before the message, identity and
  // emptiness checks, so a commit refused afterwards still leaves the refreshed TREE behind.
  // pre-commit then runs against that index; a hook that ran may have re-staged files, which git
  // folds into the commit tree in memory without a second index write.
  let treeId = await writeIndexCacheTree(ctx);
  if (await runPreCommitHook(ctx, noVerify)) treeId = await treeAfterHook(ctx);
  // A resolution commit for a pending merge / cherry-pick / revert reuses MERGE_MSG as its draft.
  const resolvingPending =
    mergeHead !== undefined || cherryPickHead !== undefined || revertHead !== undefined;
  // A given message never reads the drafts, as git's `-m` does not.
  const squashDraft = opts.message.length > 0 ? undefined : await readSquashMsg(ctx);
  const draftSource: DraftSource = resolvingPending ? 'merge' : 'message';
  const messageSource = messageSourceOf(opts.message, draftSource, squashDraft);
  const resolved = await resolveCommitMessage(ctx, opts, resolvingPending, squashDraft);
  const config = await readConfig(ctx);
  const configUser = toAuthor(config.user);
  if (opts.author === undefined && configUser === undefined) {
    // No explicit author and no usable config identity (unset, signingKey-only,
    // or a valueless name/email) — surface a valueless key as CONFIG_MISSING_VALUE
    // before falling back to the default identity.
    await assertNoValuelessConfig(ctx, 'user', undefined, ['name', 'email']);
  }
  const ownIdentity = resolveAuthor(buildResolverInput(opts.author, configUser));
  const committer = resolveCommitter(buildCommitterInput(opts.committer, ownIdentity, configUser));
  const whence = await commitWhenceOf(ctx, markers);
  const author = await authorOf(ctx, whence, opts.author, ownIdentity, cherryPickHead);
  const head = await readHeadRaw(ctx);
  const parentId = head.kind === 'symbolic' ? await tryResolve(ctx, head.target) : head.id;
  const parents = await buildParents(ctx, parentId, markers.mergeHeads);
  if (!opts.allowEmpty && parentId !== undefined && mergeHead === undefined) {
    // Tree-equality guard intentionally skipped during a merge resolution
    // (mergeHead !== undefined). A merge commit with a tree identical to
    // HEAD's IS the canonical "user accepted all ours" outcome — it is a
    // genuine two-parent commit even when the tree didn't change. Refusing
    // it here would force users into noisy --allow-empty for a normal flow.
    const parentTree = await getParentTree(ctx, parentId);
    if (parentTree === treeId) throw nothingToCommit();
  }
  // The message hooks run once the commit is certain to happen; they may
  // rewrite the message, so the result feeds both the commit object and the reflog.
  const message = await applyCommitMessageHooks(ctx, resolved, {
    noVerify,
    allowEmptyMessage: opts.allowEmptyMessage ?? false,
    source: messageSource,
  });
  const commitData: CommitData = {
    tree: treeId,
    parents,
    author,
    committer,
    message,
    extraHeaders: [],
  };
  const gpgSignature = await resolveGpgSignature(ctx, config, commitData, committer, opts);
  const id = await createCommit(ctx, {
    ...commitData,
    ...(gpgSignature !== undefined ? { gpgSignature } : {}),
  });
  const branch = head.kind === 'symbolic' ? head.target : undefined;
  const reflogMessage = commitReflogMessage(message, parentId, whence);
  await writeCommitRef(ctx, { branch, id, parentId, reflogMessage });
  await removeCommittedState(ctx);
  // post-commit is informational — it runs after the commit lands and cannot
  // abort it (git ignores its exit code).
  await runInformationalHook(ctx, 'post-commit');
  await applyMergeAutostash(ctx);
  return { id, tree: treeId, branch, parents };
};

/** The tree of the index a pre-commit hook left behind; in memory only, as git's post-hook cache_tree_update. */
const treeAfterHook = async (ctx: Context): Promise<ObjectId> => {
  const index = await readIndex(ctx);
  rejectUnmergedIndex(index.entries);
  const carried = carriedCacheTreeOf(index.extensions, ctx.hashConfig.digestLength);
  return (await updateCacheTree(ctx, index.entries, carried, 'write')).rootTree;
};

/**
 * Tri-state signing decision: an explicit `opts.sign` always wins; leaving it
 * `undefined` falls back to `commit.gpgsign` from config. Returns `undefined`
 * when signing is off, otherwise the resolved armor (or throws).
 */
const resolveGpgSignature = async (
  ctx: Context,
  config: ParsedConfig,
  commitData: CommitData,
  committer: AuthorIdentity,
  opts: CommitOptions,
): Promise<string | undefined> => {
  const wantSign = opts.sign ?? config.commit?.gpgSign === true;
  if (!wantSign) return undefined;
  return signCommitData(ctx, config, { ...commitData, committer }, opts.signKey);
};

interface CommitRefUpdate {
  readonly branch: RefName | undefined;
  readonly id: ObjectId;
  readonly parentId: ObjectId | undefined;
  readonly reflogMessage: string;
}

/**
 * Point the commit's target at the new commit: written through the literal
 * `HEAD` via `updateRef` (CAS on its prior tip) when HEAD names a branch, or
 * detached HEAD via a raw write + reflog record.
 */
const writeCommitRef = async (ctx: Context, update: CommitRefUpdate): Promise<void> => {
  const { branch, id, parentId, reflogMessage } = update;
  if (branch !== undefined) {
    // Stryker disable next-line ObjectLiteral: equivalent — parentId is read from `branch` itself and the library is single-threaded, so the CAS `expected` always equals the ref's current value; dropping it cannot change the outcome.
    await updateRef(
      ctx,
      'HEAD' as RefName,
      id,
      parentId !== undefined ? { expected: parentId, reflogMessage } : { reflogMessage },
    );
    return;
  }
  await getRefStore(ctx).applyRefUpdates([
    {
      kind: 'set',
      name: 'HEAD' as RefName,
      id,
      reflog: { oldId: parentId ?? zeroOid(ctx.hashConfig), newId: id, message: reflogMessage },
    },
  ]);
};

interface PendingMarkers {
  readonly mergeHead: ObjectId | undefined;
  /** Every MERGE_HEAD line; `mergeHead` is the first. */
  readonly mergeHeads: ReadonlyArray<ObjectId> | undefined;
  readonly cherryPickHead: ObjectId | undefined;
  readonly revertHead: ObjectId | undefined;
}

const readPendingMarkers = async (ctx: Context): Promise<PendingMarkers> => {
  const mergeHeads = await readMergeHeads(ctx);
  return {
    mergeHead: mergeHeads?.[0],
    mergeHeads,
    cherryPickHead: await readCherryPickHead(ctx),
    revertHead: await readRevertHead(ctx),
  };
};

const resolvedPendingOf = (m: PendingMarkers): PendingOperation | undefined => {
  if (m.mergeHead !== undefined) return MERGE;
  if (m.cherryPickHead !== undefined) return CHERRY_PICK;
  if (m.revertHead !== undefined) return REVERT;
  return undefined;
};

const allowedPendingOf = (m: PendingMarkers): ReadonlyArray<PendingOperation> => {
  const resolved = resolvedPendingOf(m);
  return resolved !== undefined ? [REBASE, resolved] : [REBASE];
};

const resolveCommitMessage = async (
  ctx: Context,
  opts: CommitOptions,
  usePendingDraft: boolean,
  squashDraft: string | undefined,
): Promise<string> => {
  const allowEmpty = opts.allowEmptyMessage ?? false;
  if (opts.message.length > 0) return sanitizeMessage(opts.message, { allowEmpty });
  // An empty user message falls back to git's draft — SQUASH_MSG, then MERGE_MSG
  // when resolving — stripping comment lines as git's editor cleanup does.
  const pending = usePendingDraft ? ((await readMergeMsg(ctx)) ?? '') : '';
  return sanitizeMessage(stripComments(`${squashDraft ?? ''}${pending}`), { allowEmpty });
};

/** The source an empty message without a squash draft falls back to: `merge` while resolving a pending operation. */
type DraftSource = Extract<PrepareCommitMsgSource, 'merge' | 'message'>;

/**
 * git's `prepare-commit-msg` source: `message` for a given message (`-m`),
 * else `squash` over a `SQUASH_MSG` draft, else `draftSource` — `merge` over a resolution's.
 */
const messageSourceOf = (
  message: string,
  draftSource: DraftSource,
  squashDraft: string | undefined,
): PrepareCommitMsgSource => {
  if (message.length > 0) return 'message';
  if (squashDraft !== undefined) return 'squash';
  return draftSource;
};

/** git's `sequencer_determine_whence`: what the commit being made concludes. */
type CommitWhence = 'merge' | 'cherry-pick' | 'rebase-pick' | 'plain';

const commitWhenceOf = async (ctx: Context, markers: PendingMarkers): Promise<CommitWhence> => {
  if (markers.mergeHead !== undefined) return 'merge';
  if (markers.cherryPickHead === undefined) return 'plain';
  const atRebasePick =
    (await rebaseInProgress(ctx)) && (await readRebaseHead(ctx)) === markers.cherryPickHead;
  return atRebasePick ? 'rebase-pick' : 'cherry-pick';
};

/** A commit concluding a pick keeps the picked commit's author unless one is given, as git does. */
const authorOf = async (
  ctx: Context,
  whence: CommitWhence,
  explicit: AuthorIdentity | undefined,
  own: AuthorIdentity,
  pickedHead: ObjectId | undefined,
): Promise<AuthorIdentity> => {
  if (explicit !== undefined) return explicit;
  if (pickedHead === undefined || whence === 'merge') return own;
  return (await readCommitData(ctx, pickedHead)).author;
};

/**
 * Build the catalogued reflog message for a commit: `commit (initial):` for the
 * first commit on a branch, `commit (merge):` / `commit (cherry-pick):` /
 * `commit (rebase):` when concluding that operation, `commit:` otherwise.
 * `<subject>` is the message's first line.
 */
const commitReflogMessage = (
  message: string,
  parentId: ObjectId | undefined,
  whence: CommitWhence,
): string => {
  const subject = subjectLine(message);
  if (parentId === undefined) return commitInitialReflog(subject);
  if (whence === 'merge') return commitMergeReflog(subject);
  if (whence === 'cherry-pick') return commitCherryPickReflog(subject);
  if (whence === 'rebase-pick') return commitRebaseReflog(subject);
  return commitReflog(subject);
};

/**
 * git's `commit` parents: HEAD, then — resolving a merge — every MERGE_HEAD
 * line, reduced by `reduce_heads` unless MERGE_MODE reads `no-ff`.
 */
const buildParents = async (
  ctx: Context,
  parentId: ObjectId | undefined,
  mergeHeads: ReadonlyArray<ObjectId> | undefined,
): Promise<ReadonlyArray<ObjectId>> => {
  const head = parentId === undefined ? [] : [parentId];
  if (mergeHeads === undefined) return head;
  const parents = [...head, ...mergeHeads];
  return (await readsNoFastForward(ctx)) ? parents : reduceHeads(ctx, parents);
};

const toAuthor = (
  user:
    | { readonly name?: string; readonly email?: string; readonly signingKey?: string }
    | undefined,
): AuthorIdentity | undefined => {
  // A signingKey-only user (no name/email) is not an identity.
  if (user?.name === undefined || user?.email === undefined) return undefined;
  return {
    name: user.name,
    email: user.email,
    timestamp: Math.floor(Date.now() / 1000),
    timezoneOffset: '+0000',
  };
};

const buildResolverInput = (
  explicit: AuthorIdentity | undefined,
  configUser: AuthorIdentity | undefined,
): { readonly explicit?: AuthorIdentity; readonly configUser?: AuthorIdentity } => {
  const out: { explicit?: AuthorIdentity; configUser?: AuthorIdentity } = {};
  if (explicit !== undefined) out.explicit = explicit;
  if (configUser !== undefined) out.configUser = configUser;
  return out;
};

const buildCommitterInput = (
  explicit: AuthorIdentity | undefined,
  author: AuthorIdentity | undefined,
  configUser: AuthorIdentity | undefined,
): {
  readonly explicit?: AuthorIdentity;
  readonly author?: AuthorIdentity;
  readonly configUser?: AuthorIdentity;
} => {
  const out: {
    explicit?: AuthorIdentity;
    author?: AuthorIdentity;
    configUser?: AuthorIdentity;
  } = {};
  if (explicit !== undefined) out.explicit = explicit;
  if (author !== undefined) out.author = author;
  if (configUser !== undefined) out.configUser = configUser;
  return out;
};

const tryResolve = async (ctx: Context, name: RefName): Promise<ObjectId | undefined> => {
  try {
    return await resolveRef(ctx, name);
  } catch {
    return undefined;
  }
};

const getParentTree = async (ctx: Context, parentId: ObjectId): Promise<ObjectId> => {
  const obj = await readObject(ctx, parentId);
  if (obj.type !== 'commit') return zeroOid(ctx.hashConfig);
  return obj.data.tree;
};
