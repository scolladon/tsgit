import {
  branchExists,
  checkoutDetachPathArgument,
  checkoutNonCommit,
  checkoutOverwriteDirty,
  checkoutStartPointNotCommit,
  invalidOption,
  noInitialCommit,
  pathspecNoMatch,
  revparseUnresolved,
} from '../../domain/commands/error.js';
import { errorDataCode } from '../../domain/error-data-code.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPath,
  type IndexPathKey,
  indexPathKey,
} from '../../domain/git-index/index-path-key.js';
import {
  emptyTreeOid,
  FILE_MODE,
  type FileMode,
  type FilePath,
  type ObjectId,
  type RefName,
  zeroOid,
} from '../../domain/objects/index.js';
import { newBranchRef, validateRefName } from '../../domain/refs/index.js';
import { HEADS_PREFIX } from '../../domain/refs/ref-prefixes.js';
import type { Context } from '../../ports/context.js';
import type { CheckoutMetadata } from '../primitives/internal/apply-smudge-filter.js';
import { ignoreSubmodulesRefusal } from '../primitives/internal/diff-config-gate.js';
import { withFilterProcessPool } from '../primitives/internal/filter-process-pool.js';
import type { IndexLock } from '../primitives/internal/index-lock.js';
import { peelChain, tagHop } from '../primitives/internal/peel-chain.js';
import {
  assertOperationalRepositoryWithCommandKeys,
  type CommandBooleanKeys,
  type HeadState,
} from '../primitives/internal/repo-state.js';
import type { IsVerified } from '../primitives/internal/smudge-racily-clean.js';
import {
  type JudgedMaterialization,
  type MaterializeTreeOpts,
  materializeTreeJudging,
} from '../primitives/materialize-tree.js';
import { assertEverySourceLoadable } from '../primitives/object-store.js';
import { indexPath } from '../primitives/path-layout.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { loadSparseMatcher } from '../primitives/read-sparse-checkout.js';
import { readTree } from '../primitives/read-tree.js';
import { getRefStore } from '../primitives/ref-store.js';
import {
  refResolvesForReading,
  resolveRefForReading,
  resolveRefOrMissing,
} from '../primitives/resolve-ref.js';
import { runInformationalHook } from '../primitives/run-hook.js';
import { synthesizeTreeFromIndex } from '../primitives/synthesize-tree-from-index.js';
import { walkTreeWithLossyBytes } from '../primitives/walk-tree.js';
import { type BranchCreateResult, type BranchTrack, branchCreate } from './branch.js';
import { removeBranchState } from './internal/branch-state.js';
import { checkoutMetadataFor } from './internal/checkout-metadata.js';
import { narrowedToFirstPath } from './internal/first-blocking-path.js';
import { acquireIndexLock } from './internal/index-update.js';
import { checkFilename } from './internal/misspelt-revision.js';
import {
  type CommandPathspec,
  type PositivePathspec,
  resolveCommandPathspec,
  trackPositives,
  unmatchedPositives,
} from './internal/pathspec-intake.js';
import { BRANCH_FLAG, FILE_FLAG } from './internal/post-checkout.js';
import { interpretBranchName, previousCheckoutArg } from './internal/prior-checkout.js';
import { refreshedIndex } from './internal/refresh-index.js';
import {
  type GuessedBranch,
  parseRemoteBranch,
  readCheckoutGuess,
} from './internal/remote-branch-guess.js';
import { readHeadRaw } from './internal/repo-state.js';
import { resolveRevisionExpression } from './internal/revision-expression.js';
import { resolveRevisionName } from './internal/revision-name.js';
import { rejectUnmergedIndex } from './internal/unmerged-index.js';

/** git's `checkout -b <name> [--track|--no-track] <rev>`: create `name` at `rev`, then switch to it. */
export interface CheckoutCreateBranch {
  readonly name: string;
  readonly track?: BranchTrack;
  readonly noTrack?: boolean;
}

export interface CheckoutSwitchOptions {
  /** The commit to switch to; omitted means HEAD, as git's bare `checkout [-b <name>]`. */
  readonly rev?: string;
  readonly detach?: boolean;
  readonly force?: boolean;
  readonly createBranch?: CheckoutCreateBranch;
  /**
   * git's `--[no-]guess`: whether a name no revision answers may create the
   * local branch one remote tracks under that name. Omitted, `checkout.guess`
   * decides.
   */
  readonly guess?: boolean;
}

export interface CheckoutPathsOptions {
  readonly paths: ReadonlyArray<string>;
  /**
   * Where the paths are restored from: `'index'` (the default), or a revision
   * naming a commit or a tree — a branch or tag name, `HEAD`, an object id, a
   * revision expression such as `HEAD~1`.
   */
  readonly source?: 'index' | string;
}

export type CheckoutOptions = CheckoutSwitchOptions | CheckoutPathsOptions;

export interface CheckoutResult {
  readonly branch: RefName | undefined;
  readonly id: ObjectId;
  readonly detached: boolean;
  readonly changedPaths: number;
  /**
   * The branch this checkout created — by `createBranch`, or by git's guess of a
   * local branch from a remote-tracking ref — and the upstream it recorded.
   * Absent when no branch ref was written, an unborn `createBranch` included.
   */
  readonly createdBranch?: BranchCreateResult;
}

const CHECKOUT_MATERIALIZE_OP = 'checkout:materialize';
const INDEX_SOURCE = 'index';
const CHECKOUT_COMMAND_KEYS: CommandBooleanKeys = {
  section: 'checkout',
  keys: ['guess'],
  operation: 'checkout',
};

const isPaths = (opts: CheckoutOptions): opts is CheckoutPathsOptions =>
  'paths' in opts && opts.paths !== undefined;

/** A branch a switch attaches to, and the object that one read found it naming. */
interface HeldBranch {
  readonly ref: RefName;
  readonly id: ObjectId;
}

/**
 * git's own branch-argument parse reads `refs/heads/<arg>` before anything else:
 * a name a branch carries keeps the switch on that branch, and only that.
 * `undefined` for a name that does not format as a refname either — git's own
 * `check_refname_format` gate before the same read.
 */
const branchFor = async (ctx: Context, rev: string): Promise<HeldBranch | undefined> => {
  const ref = formattedBranchRef(rev);
  if (ref === undefined) return undefined;
  // git's `refs_read_ref`: a dangling or broken branch is no branch to attach to.
  const id = await resolveRefForReading(ctx, ref);
  return id === undefined ? undefined : { ref, id };
};

const INVALID_REF_CODE = 'INVALID_REF';

/** `refs/heads/<rev>` when it formats as a refname, else `undefined`; any other failure propagates. */
const formattedBranchRef = (rev: string): RefName | undefined => {
  try {
    return validateRefName(`${HEADS_PREFIX}${rev}`);
  } catch (error) {
    if (errorDataCode(error) === INVALID_REF_CODE) return undefined;
    throw error;
  }
};

/** git's `get_oid_mb`: the name through the ref ladder, else the whole revision grammar. */
const resolveSwitchTarget = async (ctx: Context, arg: string): Promise<ObjectId | undefined> =>
  (await resolveRevisionName(ctx, arg)) ?? resolveRevisionExpression(ctx, arg);

/**
 * A switch argument no revision answers: git hands it to `checkout_paths` as the caller spelled
 * it, and restores what it matches from the index. `parse_pathspec` refuses an argument it cannot
 * read first; then `-b` refuses, naming a start point no branch can come from, then `--detach`,
 * which takes no path argument.
 */
const unresolvedSwitch = async (ctx: Context, opts: TargetedSwitch): Promise<CheckoutResult> => {
  resolveCommandPathspec(ctx, [opts.rev]);
  if (opts.createBranch !== undefined) {
    throw checkoutStartPointNotCommit(opts.rev, opts.createBranch.name);
  }
  if (opts.detach === true) throw checkoutDetachPathArgument(opts.rev);
  return pathRestore(ctx, { paths: [opts.rev] });
};

/** A switch whose target is spelled: an omitted `rev` already reads as HEAD. */
type TargetedSwitch = CheckoutSwitchOptions & { readonly rev: string };

/** What a switch argument names: its spelling, the branch it attaches to, and the object. */
interface SwitchTarget {
  readonly arg: string;
  readonly branchName: string;
  readonly onBranch: RefName | undefined;
  readonly object: ObjectId;
}

/**
 * A switch argument resolves to a target, with the request that reaches it (the caller's, or the
 * one a guessed branch rewrites it into), or to nothing: its caller then reads it as paths.
 */
type SwitchResolution =
  | { readonly kind: 'target'; readonly request: TargetedSwitch; readonly target: SwitchTarget }
  | { readonly kind: 'unresolved' };

const UNRESOLVED: SwitchResolution = { kind: 'unresolved' };

/** The HEAD a switch leaves: as read before the switch, and the commit it named. */
interface SwitchOrigin {
  readonly priorHead: HeadState;
  readonly headOid: ObjectId | undefined;
}

const HEAD_ALIAS = '@';
const HEAD_NAME = 'HEAD';

/** git's `parse_branchname_arg`: the branch `refs/heads/<arg>` names, else the revision ladder. */
const resolveSwitch = async (ctx: Context, opts: TargetedSwitch): Promise<SwitchResolution> => {
  const arg = previousCheckoutArg(opts.rev);
  const named = await resolveSwitchTarget(ctx, arg);
  const branchName = arg === HEAD_ALIAS ? HEAD_NAME : await interpretBranchName(ctx, arg);
  const branch = await branchFor(ctx, branchName);
  if (branch !== undefined) {
    const target = { arg, branchName, onBranch: branch.ref, object: branch.id };
    return { kind: 'target', request: opts, target };
  }
  if (named === undefined) return unnamedSwitch(ctx, opts, arg);
  return {
    kind: 'target',
    request: opts,
    target: { arg, branchName, onBranch: undefined, object: named },
  };
};

/** git's `dwim_ok` for a request: `-b` never guesses, and `checkout.guess` turns it off. */
const guessAllowed = async (ctx: Context, opts: TargetedSwitch): Promise<boolean> =>
  opts.createBranch === undefined && (opts.guess ?? (await readCheckoutGuess(ctx)));

/**
 * git's `parse_branchname_arg` miss path: the argument is probed as a path before anything judges
 * it, `-b` and `--detach` included; then a guessed ref rewrites the request into
 * `checkout -b <arg> <ref>`, aimed at the object the guess already read; no guess falls through.
 */
const unnamedSwitch = async (
  ctx: Context,
  opts: TargetedSwitch,
  arg: string,
): Promise<SwitchResolution> => {
  const candidate = { name: arg, namesPath: await checkFilename(ctx, arg) };
  const guessed = (await guessAllowed(ctx, opts))
    ? await parseRemoteBranch(ctx, candidate)
    : undefined;
  if (guessed === undefined) return UNRESOLVED;
  return {
    kind: 'target',
    request: guessedRequest(opts, arg, guessed),
    target: guessedTarget(guessed),
  };
};

const guessedRequest = (
  opts: TargetedSwitch,
  arg: string,
  guessed: GuessedBranch,
): TargetedSwitch => ({
  ...opts,
  rev: guessed.ref,
  createBranch: { name: arg },
});

const guessedTarget = ({ ref, id }: GuessedBranch): SwitchTarget => ({
  arg: ref,
  branchName: ref,
  onBranch: undefined,
  object: id,
});

/**
 * git's `lookup_commit_reference_gently`: the commit the object peels to, or
 * `undefined` for a tree — a blob or other non-tree-ish refuses here, as git's
 * `unable to read tree` does before any branch is validated.
 */
const switchCommit = async (ctx: Context, object: ObjectId): Promise<ObjectId | undefined> => {
  const { id, result } = await peelChain(ctx, object, readObject, tagHop);
  if (result.type === 'commit') return id;
  await readTree(ctx, object);
  return undefined;
};

/** git's `old_desc`: the branch HEAD was on, else the full object id it named. */
const headCheckoutLabel = (head: HeadState, oldOid: ObjectId): string =>
  head.kind === 'symbolic' && head.target.startsWith(HEADS_PREFIX)
    ? head.target.slice(HEADS_PREFIX.length)
    : oldOid;

/**
 * git judges a new branch in its own order before the work tree moves: the name's validity,
 * then a branch already carrying it, and only then the `--detach` conflict.
 */
const assertBranchCreatable = async (ctx: Context, opts: CheckoutSwitchOptions): Promise<void> => {
  if (opts.createBranch === undefined) return;
  const name = newBranchRef(opts.createBranch.name);
  if (await refResolvesForReading(ctx, name)) throw branchExists(name);
  if (opts.detach === true) throw invalidOption('createBranch', 'cannot be combined with detach');
};

const createRequestedBranch = async (
  ctx: Context,
  opts: CheckoutSwitchOptions,
  startPoint: string,
): Promise<BranchCreateResult | undefined> => {
  const request = opts.createBranch;
  if (request === undefined) return undefined;
  return branchCreate(ctx, { ...request, startPoint });
};

interface HeadMove {
  readonly attached: RefName | undefined;
  readonly oid: ObjectId;
  readonly oldOid: ObjectId;
  readonly message: string;
}

const moveHead = (ctx: Context, move: HeadMove): Promise<void> => {
  const reflog = { oldId: move.oldOid, newId: move.oid, message: move.message };
  const update =
    move.attached === undefined
      ? { kind: 'set' as const, name: 'HEAD' as RefName, id: move.oid, reflog }
      : { kind: 'setSymbolic' as const, name: 'HEAD' as RefName, target: move.attached, reflog };
  return getRefStore(ctx).applyRefUpdates([update]);
};

/**
 * git's two-way merge compares against HEAD's tree. A forced switch resets instead, an index that
 * was never written is an initial checkout (its absent paths are not staged deletions), and an
 * unborn HEAD is the empty tree: every staged path is then new relative to the old side. A
 * non-forced switch refreshes the index first, as git does.
 */
const headTreeOption = async (
  ctx: Context,
  opts: CheckoutSwitchOptions,
  currentIndex: GitIndex,
  headOid: ObjectId | undefined,
): Promise<{ readonly headTree?: ObjectId; readonly refreshedIndex?: boolean }> => {
  if (opts.force === true) return {};
  const indexNeverWritten =
    currentIndex.entries.length === 0 && !(await ctx.fs.exists(indexPath(ctx.layout.gitDir)));
  if (indexNeverWritten) return {};
  if (headOid === undefined)
    return { headTree: emptyTreeOid(ctx.hashConfig), refreshedIndex: true };
  return { headTree: (await readTree(ctx, headOid)).id, refreshedIndex: true };
};

/** git's `reset_tree`: a forced switch rewrites every stale entry and drops a conflict the target lacks. */
const FORCED_RESET = { forceRewriteAll: true, unmergedPaths: 'reset' } as const;

interface SwitchRequest {
  readonly opts: CheckoutSwitchOptions;
  readonly targetTree: ObjectId;
  readonly branchName: string;
  readonly oid: ObjectId;
  readonly headOid: ObjectId | undefined;
  readonly matcher: Awaited<ReturnType<typeof loadSparseMatcher>>;
}

interface SwitchIndex {
  readonly currentIndex: GitIndex;
  readonly verified?: IsVerified;
}

/**
 * The index a switch materialises from. git's `merge_working_tree` lets only a forced switch
 * discard a conflict; an unforced one starts from the refreshed index, a forced one rewrites
 * stale entries itself.
 */
const switchIndex = async (ctx: Context, opts: CheckoutSwitchOptions): Promise<SwitchIndex> => {
  const read = await readIndex(ctx);
  if (opts.force === true) return { currentIndex: read };
  rejectUnmergedIndex(read.entries);
  const { currentIndex, verified } = await refreshedIndex(ctx, read);
  return { currentIndex, verified };
};

const switchMaterializeOpts = async (
  ctx: Context,
  request: SwitchRequest,
  currentIndex: GitIndex,
): Promise<MaterializeTreeOpts> => {
  const { opts, matcher } = request;
  return {
    targetTree: request.targetTree,
    currentIndex,
    force: opts.force ?? false,
    ...(opts.force === true ? FORCED_RESET : {}),
    checkoutMetadata: await checkoutMetadataFor(ctx, request.branchName, request.oid),
    ...(await headTreeOption(ctx, opts, currentIndex, request.headOid)),
    // `exactOptionalPropertyTypes`: add `sparse` only when a matcher exists.
    ...(matcher !== undefined ? { sparse: matcher } : {}),
  };
};

/**
 * Acquire the index lock BEFORE reading the index. Wrapping the entire
 * read-materialise-commit sequence in the lock closes the TOCTOU window
 * where a concurrent index writer could otherwise stale the donor map
 * between readIndex and lock.commit.
 *
 * The index is committed unconditionally. A no-op switch re-writes byte-identical
 * bytes (harmless). Critically, a *sparse* switch can change excluded
 * entries' ids — a skip-worktree file that differs between branches —
 * while `written`/`deleted` are both 0; guarding the commit on those
 * counts would leave a stale index that the next commit serialises wrong.
 */
const materializeSwitch = async (
  ctx: Context,
  request: SwitchRequest,
): Promise<JudgedMaterialization> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const { currentIndex, verified } = await switchIndex(ctx, request.opts);
    const materializeOpts = await switchMaterializeOpts(ctx, request, currentIndex);
    const materialize = (): Promise<JudgedMaterialization> =>
      materializeTreeJudging(ctx, materializeOpts, 'oneway', 'remove');
    const result =
      request.opts.force === true
        ? await narrowedToFirstPath(materialize, checkoutOverwriteDirty)
        : await materialize();
    await lock.commit(result.newIndexEntries, 'replace', {
      verified: verified ?? result.verified,
    });
    return result;
  } finally {
    await lock.release();
  }
};

/** git's update_refs_for_switch: a bare HEAD name that resolved to no branch moves nothing. */
const HEAD_SPELLINGS: ReadonlySet<string> = new Set(['HEAD', '@']);
const staysOnHead = (opts: TargetedSwitch, branchRef: RefName | undefined): boolean =>
  HEAD_SPELLINGS.has(opts.rev) &&
  opts.detach !== true &&
  opts.createBranch === undefined &&
  branchRef === undefined;

interface SwitchFinish {
  readonly opts: TargetedSwitch;
  readonly priorHead: HeadState;
  readonly branchName: string;
  readonly arg: string;
  readonly branchRef: RefName | undefined;
  readonly oid: ObjectId;
  readonly oldOid: ObjectId;
  readonly changedPaths: number;
}

/** The branch HEAD already names: where a bare `HEAD` stays. */
const attachedBranch = (head: HeadState): RefName | undefined =>
  head.kind === 'symbolic' && head.target.startsWith(HEADS_PREFIX) ? head.target : undefined;

/** git echoes the argument it was handed, abbreviated or not, in the reflog message. */
const moveHeadForSwitch = (
  ctx: Context,
  finish: SwitchFinish,
  attached: RefName | undefined,
): Promise<void> => {
  const { opts, priorHead, branchName, oid, oldOid } = finish;
  const label = opts.createBranch?.name ?? branchName;
  const message = `checkout: moving from ${headCheckoutLabel(priorHead, oldOid)} to ${label}`;
  return moveHead(ctx, { attached, oid, oldOid, message });
};

/** git writes neither HEAD nor its reflog when a detached HEAD already names the commit. */
const isAlreadyThere = (
  { priorHead, oid, oldOid }: SwitchFinish,
  attached: RefName | undefined,
): boolean => priorHead.kind === 'direct' && attached === undefined && oid === oldOid;

/** Moves HEAD, clears branch state and announces the switch; a bare `HEAD` moves nothing. */
const finishSwitch = async (ctx: Context, finish: SwitchFinish): Promise<CheckoutResult> => {
  const { opts, priorHead, oid, oldOid } = finish;
  // git creates a `-b` branch only once the work tree has moved, then attaches HEAD to it.
  const created = await createRequestedBranch(ctx, opts, finish.arg);
  const stays = staysOnHead(opts, finish.branchRef);
  const attached = stays ? attachedBranch(priorHead) : (created?.name ?? finish.branchRef);
  if (!stays && !isAlreadyThere(finish, attached)) {
    await moveHeadForSwitch(ctx, finish, attached);
  }
  await removeBranchState(ctx, 'announce');
  // post-checkout fires after the worktree + HEAD are updated; a branch checkout flags `1`.
  await runInformationalHook(ctx, 'post-checkout', { args: [oldOid, oid, BRANCH_FLAG] });
  return {
    branch: attached,
    id: oid,
    detached: attached === undefined,
    changedPaths: finish.changedPaths,
    ...(created === undefined ? {} : { createdBranch: created }),
  };
};

interface ResolvedSwitch {
  readonly arg: string;
  readonly branchName: string;
  readonly branchRef: RefName | undefined;
  readonly oid: ObjectId;
}

/**
 * The branch lookup runs whatever `detach` says — git reads `refs/heads/<arg>` before its
 * revision ladder either way, and only the ATTACH decision consults the flag. A name no branch
 * carries detaches, as git's own fallback does: a tag, a remote-tracking path or an object id.
 * git names the argument through `get_oid_mb` first, branch or not — its warnings and its read
 * of core.warnAmbiguousRefs happen either way.
 */
const resolveCommitSwitch = async (
  ctx: Context,
  opts: TargetedSwitch,
  target: SwitchTarget,
): Promise<ResolvedSwitch> => {
  const { arg, branchName, onBranch, object } = target;
  const oid = await switchCommit(ctx, object);
  await assertBranchCreatable(ctx, opts);
  if (oid === undefined) throw checkoutNonCommit(arg);
  const detached = opts.detach === true || onBranch === undefined;
  return { arg, branchName, branchRef: detached ? undefined : onBranch, oid };
};

const switchBranch = async (ctx: Context, opts: CheckoutSwitchOptions): Promise<CheckoutResult> => {
  const priorHead = await readHeadRaw(ctx);
  if (priorHead.kind !== 'symbolic') await assertEverySourceLoadable(ctx);
  const headOid = await resolveRefOrMissing(ctx, HEAD_NAME);
  if (opts.rev === undefined && headOid === undefined) return switchUnbornToNewBranch(ctx, opts);
  const targeted = { ...opts, rev: opts.rev ?? HEAD_NAME };
  const resolution = await resolveSwitch(ctx, targeted);
  if (resolution.kind === 'unresolved') return unresolvedSwitch(ctx, targeted);
  const { request, target } = resolution;
  if (headOid !== undefined && keepsWorkingTreeAsIs(opts)) {
    return switchInPlace(ctx, request, target, { priorHead, headOid });
  }
  return switchToCommit(ctx, request, target, { priorHead, headOid });
};

/** git's switch_unborn_to_new_branch: an unborn HEAD only changes the branch it names. */
const switchUnbornToNewBranch = async (
  ctx: Context,
  opts: CheckoutSwitchOptions,
): Promise<CheckoutResult> => {
  const request = opts.createBranch;
  if (request === undefined) throw noInitialCommit();
  await assertBranchCreatable(ctx, opts);
  const target = newBranchRef(request.name);
  await getRefStore(ctx).applyRefUpdates([
    { kind: 'setSymbolic', name: HEAD_NAME as RefName, target },
  ]);
  return { branch: target, id: zeroOid(ctx.hashConfig), detached: false, changedPaths: 0 };
};

const switchRequestOf = async (
  ctx: Context,
  opts: TargetedSwitch,
  headOid: ObjectId | undefined,
  resolved: ResolvedSwitch,
): Promise<SwitchRequest> => {
  // Git objects are content-addressed and immutable: the target tree is read outside the lock.
  const target = await readTree(ctx, resolved.oid);
  // A defined matcher (`core.sparseCheckout` on) restricts the switch to in-pattern files.
  const matcher = await loadSparseMatcher(ctx);
  return { opts, targetTree: target.id, headOid, matcher, ...resolved };
};

/**
 * git's `checkout -b <name>` with nothing else on the line leaves index and work tree alone
 * (only_merge_on_switching_branches): the branch is made and HEAD moves, nothing is merged.
 */
const keepsWorkingTreeAsIs = (opts: CheckoutSwitchOptions): boolean =>
  opts.createBranch !== undefined &&
  opts.rev === undefined &&
  opts.force !== true &&
  opts.detach !== true &&
  opts.createBranch.track === undefined &&
  opts.createBranch.noTrack !== true;

const switchToCommit = async (
  ctx: Context,
  opts: TargetedSwitch,
  target: SwitchTarget,
  { priorHead, headOid }: SwitchOrigin,
): Promise<CheckoutResult> => {
  // git's merge_working_tree reads an unborn HEAD as no commit: the null oid, the empty tree.
  const oldOid = headOid ?? zeroOid(ctx.hashConfig);
  const resolved = await resolveCommitSwitch(ctx, opts, target);
  const request = await switchRequestOf(ctx, opts, headOid, resolved);
  const { written, deleted } = await materializeSwitch(ctx, request);
  return finishSwitch(ctx, {
    opts,
    priorHead,
    oldOid,
    changedPaths: written + deleted,
    ...resolved,
  });
};

const switchInPlace = async (
  ctx: Context,
  opts: TargetedSwitch,
  target: SwitchTarget,
  { priorHead, headOid }: SwitchOrigin & { readonly headOid: ObjectId },
): Promise<CheckoutResult> => {
  const resolved = await resolveCommitSwitch(ctx, opts, target);
  return finishSwitch(ctx, { opts, priorHead, oldOid: headOid, changedPaths: 0, ...resolved });
};

/** A path of the restore universe with the content the restore would write. */
type SourceEntry = IndexPath & { readonly mode: FileMode; readonly id: ObjectId };

interface PathSource {
  readonly tree: ObjectId;
  readonly metadata: CheckoutMetadata;
}

/** git dies `invalid reference` naming the revision as given, whatever step of it failed. */
const resolveSourceRevision = async (ctx: Context, rev: string): Promise<ObjectId> => {
  const id = await resolveRevisionExpression(ctx, rev);
  if (id === undefined) throw revparseUnresolved(rev);
  return id;
};

/**
 * git's `<tree-ish> -- <paths>` source: the tree to restore from, and the smudge
 * metadata naming the commit the revision peels to — the named object itself
 * when it is no commit — and the ref it resolves to.
 */
const resolvePathSource = async (ctx: Context, rev: string): Promise<PathSource> => {
  const named = await resolveSourceRevision(ctx, rev);
  const { id, result } = await peelChain(ctx, named, readObject, tagHop);
  const tree = await readTree(ctx, id);
  const treeish = result.type === 'commit' ? id : named;
  return { tree: tree.id, metadata: await checkoutMetadataFor(ctx, rev, treeish) };
};

/** The revision a path restore reads from, or `undefined` for the index. */
const pathSourceFor = (ctx: Context, source: string): Promise<PathSource | undefined> =>
  source === INDEX_SOURCE ? Promise.resolve(undefined) : resolvePathSource(ctx, source);

const pathRestore = async (ctx: Context, opts: CheckoutPathsOptions): Promise<CheckoutResult> => {
  if (opts.paths.length === 0) {
    throw invalidOption('paths', 'must not be empty');
  }
  const source = await pathSourceFor(ctx, opts.source ?? INDEX_SOURCE);
  const pathspec = resolveCommandPathspec(ctx, opts.paths);

  const materializeResult = await restoreUnderIndexLock(ctx, source, pathspec);

  // HEAD unchanged. An unborn HEAD reports the null oid, as git hands its hook.
  const head = (await resolveRefOrMissing(ctx, 'HEAD')) ?? zeroOid(ctx.hashConfig);
  // post-checkout (informational) fires after a file checkout with prev == new
  // HEAD (the restore does not move HEAD) and the file flag.
  await runInformationalHook(ctx, 'post-checkout', { args: [head, head, FILE_FLAG] });
  return {
    branch: undefined,
    id: head,
    detached: false,
    // Stryker disable next-line ArithmeticOperator: equivalent — path-restore always passes `paths: pathSet` to materializeTree, and every `pathSet` member is drawn from the source's own path universe, so the index→target diff can only classify entries as add/update/noop — never delete. `materializeResult.deleted` is therefore always 0, making `written + deleted` and `written - deleted` indistinguishable.
    changedPaths: materializeResult.written + materializeResult.deleted,
  };
};

type MaterializeResult = JudgedMaterialization;

// Takes the index lock and reads the index before the pathspec is judged, as
// git's `checkout_paths` does: a held lock or a corrupt index refuses first.
const restoreUnderIndexLock = async (
  ctx: Context,
  source: PathSource | undefined,
  pathspec: CommandPathspec,
): Promise<MaterializeResult> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const currentIndex = await readIndex(ctx);
    const universe = await restorableUniverse(ctx, source, currentIndex);
    const { matched, unmatched } = selectFromUniverse(pathspec, universe);
    refuseUnmatched(unmatched);
    const pathSet = new Set<FilePath>(matched.map(escapedPathOf));
    if (source === undefined) refuseMatchedUnmerged(currentIndex, pathSet);
    return source === undefined
      ? await materializePathRestoreFromIndex(ctx, lock, currentIndex, pathSet)
      : await materializePathRestoreLocked(ctx, lock, currentIndex, source, pathSet);
  } finally {
    await lock.release();
  }
};

// git's checkout_paths: a matched unmerged entry refuses the whole restore
// before anything is written; a tree source replaces the stages instead.
const refuseMatchedUnmerged = (currentIndex: GitIndex, pathSet: ReadonlySet<FilePath>): void =>
  rejectUnmergedIndex(currentIndex.entries.filter((entry) => pathSet.has(escapedPathOf(entry))));

// Git's checkout_paths skips a skip-worktree entry before it matches the
// pathspec, so a path only they name is refused like any unknown one. A tree
// source keeps the entry whose (mode, id) differs from the index's: update_some
// replaces it with a fresh entry that has no bit, and the restore writes it.
const restorableUniverse = async (
  ctx: Context,
  source: PathSource | undefined,
  currentIndex: GitIndex,
): Promise<ReadonlyArray<SourceEntry>> => {
  const skipped = new Map<IndexPathKey, IndexEntry>(
    currentIndex.entries
      .filter((entry) => entry.flags.skipWorktree)
      .map((entry) => [indexPathKey(entry), entry]),
  );
  const universe = await enumerateSourcePaths(ctx, source, currentIndex);
  return universe.filter(
    (entry) => !isUnchangedSkipWorktree(skipped.get(indexPathKey(entry)), entry),
  );
};

const isUnchangedSkipWorktree = (
  indexed: IndexEntry | undefined,
  candidate: SourceEntry,
): boolean =>
  indexed !== undefined && indexed.mode === candidate.mode && indexed.id === candidate.id;

// One matcher pass over the universe: what the spec selects, and which
// positives nothing reached, so the refusal needs no second scan.
const selectFromUniverse = (
  { matcher, positives }: CommandPathspec,
  universe: ReadonlyArray<IndexPath>,
): { readonly matched: IndexPath[]; readonly unmatched: ReadonlyArray<PositivePathspec> } => {
  const tracker = trackPositives(matcher, positives);
  const matched = universe.filter((entry) => tracker.observe(escapedPathOf(entry)).matched);
  return {
    matched,
    unmatched: unmatchedPositives(positives, (positive) => tracker.seen(positive)),
  };
};

// Every positive pathspec must name something in the source universe; git
// reports each unmatched one, and so does the error.
const refuseUnmatched = (unmatched: ReadonlyArray<PositivePathspec>): void => {
  const [first, ...rest] = unmatched;
  if (first === undefined) return;
  throw pathspecNoMatch(first.spelling, ...rest.map((positive) => positive.spelling));
};

// Both restores commit the index under the lock the caller holds (stat
// refreshed for restored entries) and rewrite only the matched entries that
// are stale or differ from the source. They differ in the target tree:
// - 'index' (default): the tree is synthesised from the index snapshot the
//  caller read, so the target tree and the current-index base agree.
// - 'HEAD' | ObjectId: the source's own tree.
const materializePathRestoreFromIndex = async (
  ctx: Context,
  lock: IndexLock,
  currentIndex: GitIndex,
  pathSet: ReadonlySet<FilePath>,
): Promise<MaterializeResult> => {
  const targetTree = await synthesizeTreeFromIndex(ctx, currentIndex.entries);
  const result = await materializeTreeJudging(
    ctx,
    {
      targetTree,
      currentIndex,
      force: true,
      // The target tree is synthesised FROM the index, so every entry would
      // classify `noop`; the flag lets the stale pass rewrite the matched
      // entries whose work file no longer agrees with the index.
      forceRewriteAll: true,
      paths: pathSet,
    },
    'checkoutEntry',
  );
  await lock.commit(result.newIndexEntries, 'update', { verified: result.verified });
  return result;
};

const materializePathRestoreLocked = async (
  ctx: Context,
  lock: IndexLock,
  currentIndex: GitIndex,
  source: PathSource,
  pathSet: ReadonlySet<FilePath>,
): Promise<MaterializeResult> => {
  const result = await materializeTreeJudging(
    ctx,
    {
      targetTree: source.tree,
      currentIndex,
      force: true,
      checkoutMetadata: source.metadata,
      // A matched entry whose work file is stale or differs from the source
      // is rewritten even when the index already records the source content.
      forceRewriteAll: true,
      paths: pathSet,
    },
    'checkoutEntry',
  );
  // The commit stays unconditional: git writes the index after a restore
  // whether or not an entry was rewritten, and `result.deleted` is always 0.
  await lock.commit(result.newIndexEntries, 'update', { verified: result.verified });
  return result;
};

// Enumerate the flat path universe of the path-restore source so the
// pathspec matcher can be expanded into a concrete `Set<FilePath>`.
// For `'index'`, returns every entry of the index the caller already read. For `'HEAD'` or an
// ObjectId, walks the tree and returns every non-directory entry's
// path.
//
// Bounds: the `'index'` branch inherits `MAX_INDEX_BYTES` (256 MiB)
// from `readIndex`. The tree branch inherits `MAX_FLAT_TREE_ENTRIES`
// (1M) from `walkTree` — exceeding that throws
// `TREE_ENTRY_LIMIT_EXCEEDED` before this function materialises the
// full list.
const enumerateSourcePaths = async (
  ctx: Context,
  source: PathSource | undefined,
  currentIndex: GitIndex,
): Promise<ReadonlyArray<SourceEntry>> => {
  if (source === undefined) return currentIndex.entries;
  const paths: SourceEntry[] = [];
  for await (const entry of walkTreeWithLossyBytes(ctx, source.tree)) {
    // Stryker disable next-line ConditionalExpression: equivalent — directory entries in the universe are unobservable: materializeTree filters DIRECTORY modes itself and matches by exact path, and any pathspec matching a directory also matches its (non-empty) descendant files.
    if (entry.mode !== FILE_MODE.DIRECTORY) paths.push(entry);
  }
  return paths;
};

export const checkout = (ctx: Context, opts: CheckoutOptions): Promise<CheckoutResult> =>
  withFilterProcessPool(ctx, () => checkoutInScope(ctx, opts));

const checkoutInScope = async (ctx: Context, opts: CheckoutOptions): Promise<CheckoutResult> => {
  await assertOperationalRepositoryWithCommandKeys(ctx, CHECKOUT_COMMAND_KEYS, [
    ignoreSubmodulesRefusal,
  ]);
  assertSingleCheckoutMode(opts);

  ctx.progress.start(CHECKOUT_MATERIALIZE_OP);
  try {
    return isPaths(opts) ? await pathRestore(ctx, opts) : await switchBranch(ctx, opts);
  } finally {
    ctx.progress.end(CHECKOUT_MATERIALIZE_OP);
  }
};

/** Refuses `rev` with `paths`. */
const assertSingleCheckoutMode = (opts: CheckoutOptions): void => {
  if (isPaths(opts) && 'rev' in opts && opts.rev !== undefined) {
    throw invalidOption('paths', 'cannot be combined with rev');
  }
};
