/**
 * `rebase` (non-interactive) — replay the commits unique to the current branch on
 * top of another base, faithful to git's merge backend. HEAD is detached at the
 * new base, each commit is replayed as a cherry-pick (3-way merge through the
 * shared `applyMergeToWorktree` primitive, preserving the source author with the
 * current committer), then the branch is updated and HEAD reattached at finish.
 * Conflicts stop under a byte-faithful `.git/rebase-merge/` state + `REBASE_HEAD`.
 */
import {
  checkoutOverwriteDirty,
  invalidOption,
  noOperationInProgress,
  type RebaseTodoFault,
  rebaseTodoInvalid,
  workingTreeDirty,
} from '../../domain/commands/error.js';
import { type DiffChange, sortedRecordedPaths } from '../../domain/diff/index.js';
import { type RenderedPatch, renderPatchAbbreviated } from '../../domain/diff/patch-serializer.js';
import { TsgitError } from '../../domain/error.js';
import type { IndexEntry } from '../../domain/git-index/index.js';
import { type ConflictType, type MergeConflict, replayLabels } from '../../domain/merge/index.js';
import { amendedExtraHeaders } from '../../domain/objects/amend-headers.js';
import type { CommitData, ExtraHeader } from '../../domain/objects/commit.js';
import {
  replaySubject,
  skipLeadingBlankLines,
  stripspace,
  subjectLine,
} from '../../domain/objects/commit-message.js';
import {
  type AuthorIdentity,
  emptyTreeOid,
  type FileMode,
  type FilePath,
  isDirectory,
  isOid,
  type ObjectId,
  type ObjectType,
  type RefName,
  zeroOid,
} from '../../domain/objects/index.js';
import {
  buildCombinedMessage,
  type CombinedMessageEntry,
  firstCommitMessage,
  markOriginallyEmpty,
  type RebaseLabelLine,
  type RebaseResetLine,
  type RebaseTodoAction,
  type RebaseTodoEntry,
  type RebaseTodoLine,
  sourceTextOf,
} from '../../domain/rebase/index.js';
import {
  REBASE_FAST_FORWARD,
  REBASE_REFLOG_ACTION,
  rebaseAbortReturningTo,
  rebaseActionReflog,
  rebaseContinueReflog,
  rebaseEditReflog,
  rebaseFastForwardReflog,
  rebaseFinishOnto,
  rebaseFinishReturningTo,
  rebasePickReflog,
  rebaseRewordReflog,
  rebaseStartCheckout,
} from '../../domain/reflog/reflog-messages.js';
import type { Context } from '../../ports/context.js';
import {
  abbreviateAll,
  abbreviateObjectId,
  abbreviationOf,
  type KnownAbbreviations,
} from '../primitives/abbreviate-object-id.js';
import { readConfig } from '../primitives/config-read.js';
import { createCommit, createCommitWithStoredHeaders } from '../primitives/create-commit.js';
import { diffTopLevelEscaped } from '../primitives/diff-trees.js';
import { flattenEscapedTree } from '../primitives/flatten-tree.js';
import { removeAutoMerge } from '../primitives/internal/auto-merge-ref.js';
import {
  assertDiffConfigValid,
  assertOperationalRepositoryWithDiffConfig,
} from '../primitives/internal/diff-config-gate.js';
import { diffDriverReader } from '../primitives/internal/diff-driver.js';
import { readDiffFlag } from '../primitives/internal/diff-flags.js';
import { withoutHiddenGitlinks } from '../primitives/internal/hidden-gitlinks.js';
import { acquireIndexLock } from '../primitives/internal/index-lock.js';
import { peelChain, tagHop } from '../primitives/internal/peel-chain.js';
import {
  assertNoRefusingMarker,
  branchRefFromHead,
  readHeadRaw,
} from '../primitives/internal/repo-state.js';
import { assertNoValuelessConfig } from '../primitives/internal/valueless-config-guard.js';
import { materialisePatchFiles } from '../primitives/materialise-patch-files.js';
import {
  assertEverySourceLoadable,
  assertPrimarySourceLoadable,
} from '../primitives/object-store.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { getRefStore, type ReflogAppend, type RefUpdate } from '../primitives/ref-store.js';
import { resolveRef } from '../primitives/resolve-ref.js';
import { runHook, runInformationalHook } from '../primitives/run-hook.js';
import { updateRef } from '../primitives/update-ref.js';
import { configuredAutostash } from './internal/autostash-config.js';
import { removeBranchState, removeCommittedState } from './internal/branch-state.js';
import {
  clearCherryPickHead,
  conflictMergeMsg,
  writeCherryPickHead,
} from './internal/cherry-pick-state.js';
import {
  cleanWorkTreePreflight,
  type SubmoduleIgnoreModes,
  stagedChangePaths,
  submoduleIgnoreModes,
  unstagedChangePaths,
  type WorkTreePreflight,
} from './internal/clean-work-tree.js';
import {
  applyCommitMessageHooks,
  applyEditorMessageHook,
  applyPickMessageHook,
  cleanEditorMessage,
  cleanSequencerMessage,
  configuredCleanup,
  configuredEditorCleaning,
  type EditorCleaning,
  hookRefusal,
  indexTreeAfterHook,
  type PrepareCommitMsgSource,
  runPreCommitHook,
  sequencerCleanup,
} from './internal/commit-hooks.js';
import { sanitizeMessage } from './internal/commit-message.js';
import { resolveCurrentIdentity } from './internal/current-identity.js';
import { readCommitData, resolveHeadCommit, treeOf } from './internal/history-rewrite.js';
import {
  clearLeftoverPickState,
  clearMergeMsg,
  clearSquashMsg,
  readMergeHeads,
  writeOrigHead,
  writeSquashMsg,
} from './internal/merge-state.js';
import { namesNoObject } from './internal/misspelt-revision.js';
import { isOriginallyEmpty, originallyEmptyOids } from './internal/original-empty.js';
import { BRANCH_FLAG } from './internal/post-checkout.js';
import { previousCheckoutArg } from './internal/prior-checkout.js';
import { canFastForward } from './internal/rebase-fast-forward.js';
import {
  deleteRewrittenRefs,
  type FastForwardOutcome,
  labelHead,
  mergeTreesUnderLock,
  recreateMerge,
  resetToLabel,
} from './internal/rebase-merges-steps.js';
import { rebaseMergesTodo } from './internal/rebase-merges-todo.js';
import { type RebaseReplayInput, resolveRebaseReplay } from './internal/rebase-replay.js';
import { resolveRebaseSides } from './internal/rebase-revisions.js';
import {
  type CurrentFixup,
  clearRebaseState,
  deleteRebaseHead,
  dropFixupGroup,
  liveTodoHoldsNoLine,
  type MeldMarkers,
  type RebaseProgress,
  type RebaseState,
  type RebaseStop,
  type RebaseTodoBackup,
  type RedundantCommitPolicy,
  readAutostash,
  readCurrentFixups,
  readLiveTodoLines,
  readMessageSquash,
  readRebaseProgress,
  readRebaseState,
  readRedundantCommitPolicy,
  readRewrittenList,
  readRewrittenPending,
  serializeRewritten,
  writeAutostash,
  writeCurrentFixups,
  writeRebaseBegun,
  writeRebaseHead,
  writeRebaseStop,
  writeRescheduledLine,
  writeRescheduledPick,
} from './internal/rebase-state.js';
import { toConflictList, touchAbortSafety } from './internal/replay-sequence.js';
import {
  attemptCheckoutWorktreeToCommit,
  checkoutWorktreeToCommit,
  protectedResetWorktreeToCommit,
  refusalError,
  type WorktreeRefusal,
} from './internal/reset-worktree.js';
import { rejectUnmergedIndex } from './internal/unmerged-index.js';
import { writeContinuedIndex } from './internal/write-index-cache-tree.js';
import { evaluateRevision } from './rev-parse.js';
import { applyAutostash, createAutostash, returningAutostash } from './stash.js';

export type { ConflictType } from '../../domain/merge/index.js';

const HEAD = 'HEAD' as RefName;
/** `post-rewrite`'s command-name argument when fired from a rebase. */
const REBASE_REWRITE_LABEL = 'rebase';
/** `post-rewrite`'s command-name argument for a commit amended in place, as a squash/fixup does. */
const AMEND_REWRITE_LABEL = 'amend';

/** The interactive instruction verbs (`git rebase -i`). */
export type RebaseInteractiveAction = RebaseTodoAction;

/** One post-`$EDITOR` interactive instruction — the edited-todo line as data. */
export interface RebaseInstruction {
  readonly action: RebaseInteractiveAction;
  /** Any revision naming a commit, in or out of `onto..HEAD`, as git's todo accepts it; a merge commit only on `drop`. */
  readonly oid: string;
  /** reword: the new message (required). squash: the combined message
   *  (optional — defaults to git's combination template). Ignored otherwise. */
  readonly message?: string;
}

/** What `pull` threads into the rebase it runs — not part of the public surface. */
export interface RebaseInternalOptions {
  /** git's `GIT_REFLOG_ACTION`: the action prefix of every reflog entry this run writes. */
  readonly reflogAction: string;
}

export interface RebaseRunInput {
  /** The fork-point side — any revision that peels to a commit (`git rebase <upstream>`). */
  readonly upstream: string;
  /** `--onto <newbase>`: replay onto this base instead of `upstream`; `A...B` is their sole merge base. */
  readonly onto?: string;
  /** Present → interactive: the post-`$EDITOR` instruction list (`git rebase -i`). */
  readonly interactive?: ReadonlyArray<RebaseInstruction>;
  /**
   * `--rebase-merges[=<mode>]`: recreate the branch's merges instead of
   * flattening them. `true` is git's default `no-rebase-cousins` (a side branch
   * rooted outside the range keeps its base); `'rebase-cousins'` rebases it onto
   * the new base too.
   */
  readonly rebaseMerges?: boolean | 'rebase-cousins' | 'no-rebase-cousins';
  /**
   * `--autostash` / `--no-autostash`; unset reads `rebase.autostash`. A dirty
   * tree is stashed (`On <branch>: autostash`) and re-applied when the rebase
   * ends or aborts; a conflicting re-apply keeps the conflict and stores the
   * stash in `refs/stash`.
   */
  readonly autostash?: boolean;
}

export interface RebasedCommit {
  readonly source: ObjectId;
  readonly created: ObjectId;
}

export interface RebaseConflict {
  readonly path: FilePath;
  readonly type: ConflictType;
}

export type RebaseResult =
  | { readonly kind: 'rebased'; readonly commits: ReadonlyArray<RebasedCommit> }
  | { readonly kind: 'up-to-date' }
  | {
      readonly kind: 'conflict';
      readonly commit: ObjectId;
      readonly conflicts: ReadonlyArray<RebaseConflict>;
      readonly remaining: number;
    }
  | {
      // `edit`: a conflict-free voluntary stop, resumed by `continue` after the
      // caller amends the tree (or `skip`/`abort`).
      readonly kind: 'stopped';
      readonly commit: ObjectId;
      readonly remaining: number;
    }
  | {
      // A pick whose clean replay left HEAD's tree: HEAD stays at the last replayed
      // commit and nothing was committed for it. Resumed by `continue` (commits what
      // is staged, or drops the pick when nothing is), `skip` or `abort`.
      readonly kind: 'empty';
      readonly commit: ObjectId;
      readonly remaining: number;
    };

type ReplayOutcome =
  | {
      readonly kind: 'committed';
      readonly id: ObjectId;
      /** Set by a recreated octopus: a merge hook may have staged a change the next pick must refuse. */
      readonly stagedChangePossible?: true;
    }
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | { readonly kind: 'hook-refused'; readonly error: TsgitError }
  | { readonly kind: 'empty' }
  | WorktreeRefusal;

/** A resolved work-list entry (full oid + subject) threaded through the replay.
 *  The non-interactive path only ever plans `pick`. */
interface PlannedPick {
  readonly action: RebaseTodoAction;
  readonly oid: ObjectId;
  readonly subject?: string;
}

/** A resolved `merge -C` line. */
interface PlannedMerge {
  readonly action: 'merge';
  readonly oid: ObjectId;
  readonly labels: ReadonlyArray<string>;
  readonly subject: string;
}

/** Any resolved line of a non-interactive todo, `--rebase-merges` verbs included. */
type PlannedLine = PlannedPick | PlannedMerge | RebaseLabelLine | RebaseResetLine;

const buildTodoEntries = async (
  ctx: Context,
  oids: ReadonlyArray<ObjectId>,
): Promise<ReadonlyArray<PlannedPick>> => {
  const entries: PlannedPick[] = [];
  for (const oid of oids) {
    entries.push({
      action: 'pick',
      oid,
      subject: subjectLine((await readCommitData(ctx, oid)).message),
    });
  }
  return entries;
};

/** A staged gitlink change git's two-way checkout keeps; `entry` is `undefined` for a staged removal. */
interface CarriedGitlink {
  readonly path: FilePath;
  readonly entry: IndexEntry | undefined;
}

const sameTreeEntry = (
  a: { readonly id: ObjectId; readonly mode: FileMode } | undefined,
  b: { readonly id: ObjectId; readonly mode: FileMode } | undefined,
): boolean => a?.id === b?.id && a?.mode === b?.mode;

/**
 * git's two-way checkout keeps a staged path HEAD and `onto` agree on, and one the index
 * already holds as `onto` does; it rejects a staged version that matches neither.
 */
const assertOntoAgrees = async (
  ctx: Context,
  trees: { readonly head: ObjectId; readonly onto: ObjectId },
  carried: ReadonlyArray<CarriedGitlink>,
): Promise<void> => {
  const head = (await flattenEscapedTree(ctx, trees.head)).entries;
  const onto = (await flattenEscapedTree(ctx, trees.onto)).entries;
  const differing = carried
    .filter(
      ({ path, entry }) =>
        !sameTreeEntry(head.get(path), onto.get(path)) && !sameTreeEntry(entry, onto.get(path)),
    )
    .map(({ path }) => path);
  if (differing.length === 0) return;
  throw checkoutOverwriteDirty({ localChanges: differing, untracked: [] });
};

/** The staged gitlink changes the onto checkout must keep, or its refusal when `onto` disagrees. */
const gitlinksToCarry = async (
  ctx: Context,
  headCommit: ObjectId,
  onto: ObjectId,
  paths: ReadonlyArray<FilePath>,
): Promise<ReadonlyArray<CarriedGitlink>> => {
  // Stryker disable next-line ConditionalExpression: equivalent — an empty `paths` makes `carried` empty, so `assertOntoAgrees` has nothing to compare and the result is the same `[]`; the guard only skips the index and tree reads.
  if (paths.length === 0) return [];
  const { entries } = await readIndex(ctx);
  const carried = paths.map((path) => ({
    path,
    entry: entries.find((entry) => entry.path === path),
  }));
  const trees = { head: await treeOf(ctx, headCommit), onto: await treeOf(ctx, onto) };
  await assertOntoAgrees(ctx, trees, carried);
  return carried;
};

/** Put the carried gitlink changes back over the freshly checked-out `onto` index. */
const restageCarried = async (
  ctx: Context,
  carried: ReadonlyArray<CarriedGitlink>,
): Promise<void> => {
  // Stryker disable next-line ConditionalExpression: equivalent — with nothing carried the lock rewrites the same entries it just read, so no state differs; the guard only skips that write.
  if (carried.length === 0) return;
  const lock = await acquireIndexLock(ctx);
  try {
    const carriedPaths = new Set(carried.map(({ path }) => path));
    const kept = (await readIndex(ctx)).entries.filter((entry) => !carriedPaths.has(entry.path));
    const restaged = carried.flatMap(({ entry }) => (entry === undefined ? [] : [entry]));
    await lock.commit([...kept, ...restaged], 'update');
  } finally {
    await lock.release();
  }
};

/** A checkout of `onto` that refuses ends the rebase git had begun — state gone, autostash re-applied — HEAD staying where it was. */
const checkoutOntoOrEnd = async (ctx: Context, onto: ObjectId): Promise<void> => {
  try {
    await checkoutWorktreeToCommit(ctx, onto);
  } catch (error) {
    await endRebaseState(ctx);
    throw error;
  }
};

/** git's `reset_head` runs post-checkout once HEAD is detached at the rebase start. */
const firePostCheckoutAtStart = (ctx: Context, from: ObjectId, to: ObjectId): Promise<void> =>
  runInformationalHook(ctx, 'post-checkout', { args: [from, to, BRANCH_FLAG] });

/**
 * Detach HEAD onto `onto` — git's `rebase (start): checkout <onto>`. As a real
 * checkout it also resets the index + working tree to `onto`'s tree, so the
 * replay begins from a clean `onto` state (a dropped empty pick never commits the
 * index, so without this a later pick would replay against a stale index).
 */
const detachHead = async (
  ctx: Context,
  fromHead: ObjectId,
  onto: ObjectId,
  ontoName: string,
  reflogAction: string,
  carried: ReadonlyArray<CarriedGitlink>,
): Promise<void> => {
  await checkoutOntoOrEnd(ctx, onto);
  await writeOrigHead(ctx, fromHead);
  await getRefStore(ctx).applyRefUpdates([
    {
      kind: 'set',
      name: HEAD,
      id: onto,
      reflog: {
        oldId: fromHead,
        newId: onto,
        message: rebaseStartCheckout(ontoName, reflogAction),
      },
    },
  ]);
  await restageCarried(ctx, carried);
  await firePostCheckoutAtStart(ctx, fromHead, onto);
};

/**
 * Apply commit `C`'s diff onto the running detached HEAD `ourId` as a 3-way merge
 * under the index lock, WITHOUT committing — the caller decides what to commit.
 * Shared by the non-interactive replay (`replayOne`) and the interactive engine.
 * Returns the merged tree (plus `ourId`'s tree, for an empty-change check) or the
 * conflict set (the unmerged index is left written).
 */
const mergeUnderLock = async (
  ctx: Context,
  source: ObjectId,
  cData: CommitData,
  ourId: ObjectId,
  known: KnownAbbreviations | undefined,
) => {
  const parentId = cData.parents[0];
  const abbrev = await abbreviationOf(ctx, known, source);
  return mergeTreesUnderLock(ctx, {
    baseTree: parentId !== undefined ? await treeOf(ctx, parentId) : undefined,
    ours: ourId,
    theirsTree: cData.tree,
    labels: replayLabels(abbrev, replaySubject(cData.message)),
    indexAs: 'on-disk',
  });
};

/** git keeps a commit that started empty and drops only one the replay made empty; `keep` commits
 *  the replayed one too. */
const becameEmpty = async (
  ctx: Context,
  outcome: { readonly mergedTree: ObjectId; readonly oursTree: ObjectId },
  cData: CommitData,
  onEmpty: RedundantCommitPolicy,
): Promise<boolean> =>
  onEmpty !== 'keep' &&
  outcome.mergedTree === outcome.oursTree &&
  !(await isOriginallyEmpty(ctx, cData));

/** Apply one commit onto the detached HEAD `ourId`; commit it (single-parent,
 *  `rebase (pick)`) when the clean merge changed the tree, else report `empty`. */
const replayOne = async (
  ctx: Context,
  source: ObjectId,
  cData: CommitData,
  ourId: ObjectId,
  { reflogAction, onEmpty, fresh }: Pick<ReplayContext, 'reflogAction' | 'onEmpty' | 'fresh'>,
): Promise<ReplayOutcome> => {
  await clearLeftoverPickState(ctx);
  if (cData.parents[0] === ourId) return fastForwardReplayed(ctx, source, reflogAction);
  const outcome = await mergeUnderLock(ctx, source, cData, ourId, fresh?.known);
  if (outcome.kind !== 'clean') return outcome;
  if (await becameEmpty(ctx, outcome, cData, onEmpty)) return { kind: 'empty' };
  const picked = await hookRefusal(() =>
    commitPick(ctx, outcome.mergedTree, cData, ourId, reflogAction),
  );
  return picked.kind === 'refused'
    ? { kind: 'hook-refused', error: picked.error }
    : { kind: 'committed', id: picked.value };
};

/** Keep `source` verbatim by fast-forwarding to it; an occupant refuses before HEAD moves. */
const fastForwardReplayed = async (
  ctx: Context,
  source: ObjectId,
  reflogAction: string,
): Promise<ReplayOutcome> => {
  const moved = await fastForwardOnto(ctx, source, rebaseFastForwardReflog(reflogAction));
  return moved.kind === 'refused' ? moved : { kind: 'committed', id: source };
};

/** The message a sequencer commit lands with: the hook's edit, then `commit.cleanup`. */
const pickMessage = async (ctx: Context, message: string): Promise<string> => {
  const edited = await applyPickMessageHook(ctx, message);
  return cleanSequencerMessage(ctx, await configuredCleanup(ctx), edited);
};

/** The same two steps over a group's running template, whose own lines open with `#` whatever is configured. */
const templateMessage = async (ctx: Context, template: string): Promise<string> => {
  const edited = await applyPickMessageHook(ctx, template);
  return sequencerCleanup(await configuredCleanup(ctx))(edited);
};

/** Commit a clean pick's tree onto `ourId` and advance HEAD with `rebase (pick)`. */
const commitPick = async (
  ctx: Context,
  tree: ObjectId,
  cData: CommitData,
  ourId: ObjectId,
  reflogAction: string,
): Promise<ObjectId> => {
  const message = await pickMessage(ctx, cData.message);
  const committer = await resolveCurrentIdentity(ctx);
  const id = await createCommit(ctx, {
    tree,
    parents: [ourId],
    author: cData.author,
    committer,
    message,
    extraHeaders: [],
  });
  await updateRef(ctx, HEAD, id, {
    expected: ourId,
    reflogMessage: rebasePickReflog(subjectLine(message), reflogAction),
  });
  await clearMergeMsg(ctx);
  await runInformationalHook(ctx, 'post-commit');
  return id;
};

/** Whether either side of the change is a sub-tree. */
const isDirectoryChange = (change: DiffChange): boolean =>
  ('oldMode' in change && isDirectory(change.oldMode)) ||
  ('newMode' in change && isDirectory(change.newMode));

/** Both sides of every change, and the zero id that stands for a missing one, abbreviated against
 *  the store as it stands now: the stopped merge has written its blobs by then. */
const patchAbbreviations = (
  ctx: Context,
  changes: ReadonlyArray<DiffChange>,
): Promise<KnownAbbreviations> => {
  const ids = changes.flatMap((change) => [
    ...('oldId' in change ? [change.oldId] : []),
    ...('newId' in change ? [change.newId] : []),
  ]);
  return abbreviateAll(ctx, [zeroOid(ctx.hashConfig), ...ids]);
};

const NO_PATCH: RenderedPatch = { text: '' };

/** What a stopped pick has written before git makes the patch, so a refusal over it leaves them. */
interface PickLeftovers {
  readonly cherryPickHead?: ObjectId;
  readonly squashMsg?: string;
}

const writePickLeftovers = async (
  ctx: Context,
  { cherryPickHead, squashMsg }: PickLeftovers,
): Promise<void> => {
  if (cherryPickHead !== undefined) await writeCherryPickHead(ctx, cherryPickHead);
  if (squashMsg !== undefined) await writeSquashMsg(ctx, squashMsg);
};

/** A stop as git writes it when nothing is wrong with its patch. */
type WholeStop = RebaseStop & { readonly message: string };

/** What git writes when no pick wrote the message: the commit's own, and a newline after it. */
const unpickedMessage = (message: string): string => `${skipLeadingBlankLines(message)}\n`;

/** git dies over a heading pattern, an ignore value or a missing blob while it makes the patch: an
 *  `amend` is never written then, nor the `message` of a fast-forwarded commit, which no pick wrote
 *  before. */
const writeStopOrRefuse = async (
  ctx: Context,
  stop: WholeStop,
  { refusal }: RenderedPatch,
  leftovers: PickLeftovers,
): Promise<void> => {
  await writePickLeftovers(ctx, leftovers);
  const { amend, message, ...reached } = stop;
  const fastForwarded = amend === stop.stoppedSha;
  if (refusal === undefined) {
    return writeRebaseStop(
      ctx,
      fastForwarded ? { ...stop, message: unpickedMessage(message) } : stop,
    );
  }
  await writeRebaseStop(ctx, fastForwarded ? reached : { ...reached, message });
  throw refusal;
};

const SUPPRESS_BLANK_EMPTY = ['suppressBlankEmpty', 'suppress-blank-empty'] as const;

/** What git's patch lists: the top level only (a sub-tree would also be hydrated as a blob), less
 *  the gitlinks of the submodules it ignores, which must reach neither a config nor an attribute read. */
const patchChanges = (
  changes: ReadonlyArray<DiffChange>,
  submodules: SubmoduleIgnoreModes,
): Promise<ReadonlyArray<DiffChange>> =>
  withoutHiddenGitlinks(
    changes.filter((change) => !isDirectoryChange(change)),
    submodules.hidesGitlink,
  );

/** The stopped commit's patch. What refuses it is handed back, since git has advanced the rebase's
 *  state by the time it makes the patch: the stop is written, then the refusal is thrown. */
const renderCommitPatch = async (
  ctx: Context,
  cData: CommitData,
  submodules: SubmoduleIgnoreModes,
): Promise<RenderedPatch> => {
  const parentId = cData.parents[0];
  // git's log-tree shows no diff for a root commit.
  if (parentId === undefined) return NO_PATCH;
  try {
    return await renderDiffAgainst(ctx, parentId, cData, submodules);
  } catch (error) {
    if (error instanceof TsgitError) return { ...NO_PATCH, refusal: error };
    throw error;
  }
};

/** Render `parentId..commit` for `.git/rebase-merge/patch`. */
const renderDiffAgainst = async (
  ctx: Context,
  parentId: ObjectId,
  cData: CommitData,
  submodules: SubmoduleIgnoreModes,
): Promise<RenderedPatch> => {
  const parentTree = await treeOf(ctx, parentId);
  const diff = await diffTopLevelEscaped(ctx, parentTree, cData.tree);
  const changes = await patchChanges(diff.changes, submodules);
  const files = await diffDriverReader(ctx).drive(await materialisePatchFiles(ctx, changes));
  const known = await patchAbbreviations(ctx, changes);
  const abbreviate = (id: string): string => known.get(id as ObjectId) ?? id;
  const quotePath = (await readConfig(ctx)).core?.quotePath ?? true;
  const highBytes = quotePath ? 'escape' : 'keep';
  const suppressBlankEmpty = await readDiffFlag(ctx, SUPPRESS_BLANK_EMPTY, false);
  const indentHeuristic = await readDiffFlag(ctx, ['indentHeuristic'], true);
  const style = { abbreviate, highBytes, suppressBlankEmpty, indentHeuristic } as const;
  return renderPatchAbbreviated(files, style);
};

/** What finishing a rebase moves: the branch (none when detached) from its original tip. */
interface FinishSides {
  readonly branch: RefName | undefined;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  readonly reflogAction: string;
}

/** What a fresh run builds when it starts: git writes the backup then, and marks every line it writes after. */
interface FreshStop {
  readonly backup: RebaseTodoBackup;
  /** git's generator text for the lines of a fresh run: a commit empty by origin carries its mark. */
  readonly mark: (lines: ReadonlyArray<RebaseTodoLine>) => ReadonlyArray<RebaseTodoLine>;
  /** git abbreviates its whole todo before the first pick, so what a pick writes cannot lengthen a later one. */
  readonly known: KnownAbbreviations;
}

/** The first stop of a fresh run: the backup holds git's default todo, marks included. */
const freshStopOf = async (
  ctx: Context,
  header: RebaseTodoBackup['header'],
  defaultTodo: ReadonlyArray<PlannedLine>,
): Promise<FreshStop> => {
  const empty = await originallyEmptyOids(
    ctx,
    defaultTodo.flatMap((line) => (line.action === 'pick' ? [line.oid] : [])),
  );
  const mark = (lines: ReadonlyArray<RebaseTodoLine>) => markOriginallyEmpty(lines, empty);
  const known = await abbreviateAll(
    ctx,
    defaultTodo.flatMap((line) => ('oid' in line ? [line.oid] : [])),
  );
  return { backup: { header, todo: mark(defaultTodo) }, mark, known };
};

/** The lines a stop writes. A fresh run stops once with git's generator text and the backup git writes
 *  at its start; a resume has none and writes back the lines it read, marks already in their subjects. */
const freshStopLines = (
  sides: { readonly fresh?: FreshStop },
  done: ReadonlyArray<RebaseTodoLine>,
  remaining: ReadonlyArray<RebaseTodoLine>,
): {
  readonly done: ReadonlyArray<RebaseTodoLine>;
  readonly remaining: ReadonlyArray<RebaseTodoLine>;
  readonly backup?: RebaseTodoBackup;
} => {
  if (sides.fresh === undefined) return { done, remaining };
  const { backup, mark } = sides.fresh;
  return { done: mark(done), remaining: mark(remaining), backup };
};

/** The shared context a replay loop needs to stop or finish. `branch` is
 *  `undefined` for a detached-HEAD rebase (head-name = `detached HEAD`). */
interface ReplayContext extends FinishSides {
  /** Instructions completed before this loop (a stop's `done` prepends these). */
  readonly doneBefore: ReadonlyArray<PlannedLine>;
  /** Instructions to replay in this loop (the live `git-rebase-todo`). */
  readonly todo: ReadonlyArray<PlannedLine>;
  /** Set on a fresh run only: git writes the backup once, at the start. */
  readonly fresh?: FreshStop;
  /** Set by a flat start only: git writes its `--empty=drop` default once and reads it back on `continue`. */
  readonly redundantCommits?: RedundantCommitPolicy;
  /** What the loop does with a pick that became empty. */
  readonly onEmpty: RedundantCommitPolicy;
  /** The pre-flight's submodule ignore modes; a resumed run has its own, as git's new process does. */
  readonly submoduleIgnores: SubmoduleIgnoreModes;
}

/** Applied + rewritten state carried into a resumed replay (`continue`). */
interface ReplaySeed {
  readonly applied: ReadonlyArray<RebasedCommit>;
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
}

/** The policy a start records; a resume leaves the file git already wrote. */
const policyOf = (source: {
  readonly redundantCommits?: RedundantCommitPolicy;
}): { readonly redundantCommits?: RedundantCommitPolicy } =>
  source.redundantCommits === undefined ? {} : { redundantCommits: source.redundantCommits };

/** Persist the byte-faithful stop state when a replay conflicts. */
const persistStop = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  stopped: {
    readonly source: ObjectId;
    readonly cData: CommitData;
    readonly message: string;
    readonly cherryPickHead?: ObjectId;
  },
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>,
): Promise<void> => {
  const { source, cData, message } = stopped;
  // git's patch of a merge commit shows no diff.
  const patch =
    cData.parents.length > 1 ? NO_PATCH : await renderCommitPatch(ctx, cData, rc.submoduleIgnores);
  const stop: WholeStop = {
    headName: rc.branch ?? 'detached HEAD',
    onto: rc.onto,
    origHead: rc.origHead,
    ...freshStopLines(
      rc,
      [...rc.doneBefore, ...rc.todo.slice(0, index + 1)],
      rc.todo.slice(index + 1),
    ),
    stoppedSha: source,
    stoppedAuthor: cData.author,
    message,
    rewritten,
    patch: patch.text,
    ...policyOf(rc),
    ...(cData.parents.length > 1 ? {} : { mergeMsg: message }),
  };
  await writeStopOrRefuse(ctx, stop, patch, stopped);
};

/**
 * Finish the rebase. For a branch rebase: update the branch to the replayed tip
 * (single `rebase (finish): … onto` reflog) and reattach HEAD (`returning to
 * <branch>`). For a detached rebase: HEAD already sits at the replayed tip from
 * the last pick, so git writes nothing further — a no-op here too.
 */
const finishRebase = async (
  ctx: Context,
  { branch, origHead, onto, reflogAction }: FinishSides,
  newTip: ObjectId,
): Promise<void> => {
  if (branch === undefined) return;
  await updateRef(ctx, branch, newTip, {
    expected: origHead,
    reflogMessage: rebaseFinishOnto(branch, onto, reflogAction),
  });
  await getRefStore(ctx).applyRefUpdates([
    {
      kind: 'setSymbolic',
      name: HEAD,
      target: branch,
      reflog: {
        oldId: newTip,
        newId: newTip,
        message: rebaseFinishReturningTo(branch, reflogAction),
      },
    },
  ]);
};

/**
 * Fire the blocking `pre-rebase` hook (a non-zero exit throws `HOOK_FAILED`,
 * vetoing the rebase before any ref moves). git passes `<upstream> [<branch>]`;
 * tsgit always rebases the current HEAD, so only the upstream operand is sent.
 */
const firePreRebase = (ctx: Context, upstream: string): Promise<void> =>
  runHook(ctx, 'pre-rebase', { args: [upstream] });

/**
 * Fire the informational `post-rewrite` hook once a rebase finishes, feeding it
 * git's `<old> SP <new> LF` lines on stdin — the same bytes as the
 * `rewritten-list` state file. A no-op when nothing was rewritten (git fires it
 * only on a non-empty rewrite set).
 */
const firePostRewrite = async (
  ctx: Context,
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>,
): Promise<void> => {
  if (rewritten.length === 0) return;
  await runInformationalHook(ctx, 'post-rewrite', {
    args: [REBASE_REWRITE_LABEL],
    stdin: serializeRewritten(rewritten),
  });
};

/** git amends the group commit for each squash/fixup, and so fires `post-rewrite amend` for it. */
const fireAmendRewrite = (ctx: Context, previous: ObjectId, created: ObjectId): Promise<void> =>
  runInformationalHook(ctx, 'post-rewrite', {
    args: [AMEND_REWRITE_LABEL],
    stdin: serializeRewritten([[previous, created]]),
  });

type LineOutcome =
  | ReplayOutcome
  | { readonly kind: 'hook-refused'; readonly error: TsgitError }
  | { readonly kind: 'moved'; readonly head: ObjectId }
  | { readonly kind: 'kept' };

/** A refused `reset` step stays at the head of the todo and at the end of `done`, as git's does. */
const refuseResetStep = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>,
  refusal: WorktreeRefusal,
): Promise<never> => {
  await writeRescheduledLine(ctx, {
    rewritten,
    headName: rc.branch ?? 'detached HEAD',
    onto: rc.onto,
    origHead: rc.origHead,
    ...freshStopLines(rc, [...rc.doneBefore, ...rc.todo.slice(0, index + 1)], rc.todo.slice(index)),
    ...policyOf(rc),
  });
  throw workingTreeDirty(refusal);
};

interface LinePosition {
  readonly index: number;
  readonly cur: ObjectId;
  /** A previous merge's `pre-merge-commit` hook may have staged a change a merge must refuse. */
  readonly stagedChangePossible: boolean;
  /** The rewrites made before this line, which a refused `reset` step leaves in `rewritten-list`. */
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
}

/** The head a pick leaves behind: its commit, or the head it started from when it made none. */
const headAfterPick = (outcome: ReplayOutcome, before: ObjectId): ObjectId =>
  outcome.kind === 'committed' ? outcome.id : before;

/** git's pick ends by moving a sequencer's abort-safety to HEAD, whoever wrote that sequencer. */
const settleAbortSafety = async (
  ctx: Context,
  before: ObjectId,
  outcome: ReplayOutcome,
): Promise<ReplayOutcome> => {
  await touchAbortSafety(ctx, headAfterPick(outcome, before));
  return outcome;
};

/** Run one todo line on the detached HEAD `cur`. */
const replayLine = async (
  ctx: Context,
  rc: ReplayContext,
  { index, cur, stagedChangePossible, rewritten }: LinePosition,
): Promise<LineOutcome> => {
  const line = rc.todo[index]!;
  if (line.action === 'label') {
    await labelHead(ctx, line.label);
    return { kind: 'moved', head: cur };
  }
  if (line.action === 'reset') {
    const outcome = await resetToLabel(ctx, line.label, rc.reflogAction);
    return outcome.kind === 'refused'
      ? refuseResetStep(ctx, rc, index, rewritten, outcome)
      : outcome;
  }
  const cData = await readCommitData(ctx, line.oid);
  if (line.action !== 'merge')
    return settleAbortSafety(ctx, cur, await replayOne(ctx, line.oid, cData, cur, rc));
  const step = {
    source: line.oid,
    original: cData,
    labels: line.labels,
    head: cur,
    stagedChangePossible,
  };
  return recreateMerge(ctx, { ...step, reflogAction: rc.reflogAction });
};

/** Stop on a conflicted line; a merge records its rewrite to HEAD first, as git's does. */
const stopOnConflict = async (
  ctx: Context,
  rc: ReplayContext,
  at: { readonly index: number; readonly cur: ObjectId },
  conflicts: ReadonlyArray<MergeConflict>,
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>,
): Promise<RebaseResult> => {
  const line = rc.todo[at.index] as PlannedPick | PlannedMerge;
  const cData = await readCommitData(ctx, line.oid);
  const isMerge = line.action === 'merge';
  const recorded = isMerge ? [...rewritten, [line.oid, at.cur] as const] : rewritten;
  // git's merge stop keeps the original message; a pick's lists its conflicts.
  const message = isMerge
    ? cData.message
    : conflictMergeMsg(cData.message, sortedRecordedPaths(conflicts), await configuredCleanup(ctx));
  const stopped = { source: line.oid, cData, message };
  await persistStop(ctx, rc, at.index, stopped, recorded);
  return {
    kind: 'conflict',
    commit: line.oid,
    conflicts: toConflictList(conflicts),
    remaining: rc.todo.length - (at.index + 1),
  };
};

/**
 * git's `do_pick_commit` refuses a pick while the index differs from HEAD, gitlinks
 * counted, and leaves the pick rescheduled so `--continue` retries it and `--abort` restores.
 * Armed only where git re-reads the index: a todo opening with a pick (a `--rebase-merges` script
 * opens with a `reset` that discards the staged change) and the pick after an octopus whose merge
 * hooks may have staged a change. What a `post-commit` hook stages rides into the next pick, which
 * refuses only where it writes that path.
 */
const refuseDirtyIndexBeforePick = async (
  ctx: Context,
  rc: ReplayContext,
  at: { readonly index: number; readonly cur: ObjectId },
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>,
): Promise<void> => {
  const line = rc.todo[at.index];
  if (line?.action !== 'pick') return;
  const staged = await stagedChangePaths(ctx, await treeOf(ctx, at.cur), rc.submoduleIgnores);
  if (staged.length === 0) return;
  await writeRescheduledPick(ctx, {
    headName: rc.branch ?? 'detached HEAD',
    onto: rc.onto,
    origHead: rc.origHead,
    ...freshStopLines(
      rc,
      [...rc.doneBefore, ...rc.todo.slice(0, at.index + 1)],
      rc.todo.slice(at.index),
    ),
    pickSha: line.oid,
    rewritten,
    ...policyOf(rc),
  });
  throw workingTreeDirty({ localChanges: staged, untracked: [] });
};

/** What a rebase run and its loops share when a line is rescheduled. */
interface RescheduleSides {
  readonly branch: RefName | undefined;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  readonly fresh?: FreshStop;
  readonly redundantCommits?: RedundantCommitPolicy;
}

/** A commit line refused by an untracked occupant, as git's reschedule records it. */
interface RefusedLine {
  /** `done` before the line plus the line itself, last. */
  readonly done: ReadonlyArray<RebaseTodoLine>;
  /** The live todo, starting with the line. */
  readonly remaining: ReadonlyArray<RebaseTodoLine>;
  /** The commit `REBASE_HEAD` names. */
  readonly commit: ObjectId;
  /** Its author, for `author-script`. */
  readonly author: AuthorIdentity;
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
  readonly meld?: MeldMarkers;
}

/** Leave git's rescheduled state for a refused line, then raise the refusal as the public error. */
const refuseRescheduled = async (
  ctx: Context,
  run: RescheduleSides,
  line: RefusedLine,
  refusal: WorktreeRefusal,
): Promise<never> => {
  const { commit: pickSha, author: stoppedAuthor, ...rest } = line;
  await writeRescheduledPick(ctx, {
    headName: run.branch ?? 'detached HEAD',
    onto: run.onto,
    origHead: run.origHead,
    ...policyOf(run),
    ...rest,
    ...freshStopLines(run, line.done, line.remaining),
    pickSha,
    stoppedAuthor,
  });
  throw refusalError(refusal);
};

/** A flat loop's refused line: reschedule it with the rewrites made so far. */
const refuseFlatLine = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>,
  refusal: WorktreeRefusal,
): Promise<never> => {
  const line = rc.todo[index] as PlannedPick | PlannedMerge;
  const { author } = await readCommitData(ctx, line.oid);
  const refused: RefusedLine = {
    done: [...rc.doneBefore, ...rc.todo.slice(0, index + 1)],
    remaining: rc.todo.slice(index),
    commit: line.oid,
    author,
    rewritten,
  };
  return refuseRescheduled(ctx, rc, refused, refusal);
};

interface FlatProgress {
  cur: ObjectId;
  readonly applied: RebasedCommit[];
  readonly rewritten: Array<readonly [ObjectId, ObjectId]>;
  /** The line just replayed was an octopus whose merge hooks may have staged a change. */
  stagedCheckDue: boolean;
}

/** Fold one flat line's outcome into `flat`; a conflict is the stop to return. */
const advanceFlat = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  outcome: LineOutcome,
  flat: FlatProgress,
): Promise<RebaseResult | undefined> => {
  switch (outcome.kind) {
    case 'refused':
      return refuseFlatLine(ctx, rc, index, flat.rewritten, outcome);
    case 'moved':
      flat.cur = outcome.head;
      return undefined;
    // git's dropped empty pick takes its AUTO_MERGE with it and is not recorded as rewritten.
    case 'empty':
      if (rc.onEmpty === 'stop') return stopOnEmptyFlat(ctx, rc, index, flat);
      await removeAutoMerge(ctx);
      return undefined;
    case 'conflict':
      return stopOnConflict(ctx, rc, { index, cur: flat.cur }, outcome.conflicts, flat.rewritten);
    case 'hook-refused':
      return stopOnRefusedFlat(ctx, rc, index, flat, outcome.error);
    default: {
      const line = rc.todo[index] as PlannedPick | PlannedMerge;
      const created = outcome.kind === 'committed' ? outcome.id : flat.cur;
      if (outcome.kind === 'committed') {
        flat.applied.push({ source: line.oid, created });
        flat.stagedCheckDue = outcome.stagedChangePossible === true;
      }
      flat.rewritten.push([line.oid, created]);
      flat.cur = created;
      return undefined;
    }
  }
};

/** A refused octopus keeps the conflict-style stop; a refused pick stops as git's `sequencer_commit` does. */
const stopOnRefusedFlat = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  flat: FlatProgress,
  error: TsgitError,
): Promise<never> => {
  if ((rc.todo[index] as PlannedPick | PlannedMerge).action === 'merge') {
    await stopOnConflict(ctx, rc, { index, cur: flat.cur }, [], flat.rewritten);
  } else {
    await stopOnPick(ctx, rc, index, flat);
  }
  throw error;
};

/** Persist a flat pick's stop with git's `CHERRY_PICK_HEAD`: the message files hold the original text. */
const stopOnPick = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  flat: FlatProgress,
): Promise<PlannedPick> => {
  const line = rc.todo[index] as PlannedPick;
  const cData = await readCommitData(ctx, line.oid);
  const { message } = cData;
  const stopped = { source: line.oid, cData, message, cherryPickHead: line.oid };
  await persistStop(ctx, rc, index, stopped, flat.rewritten);
  return line;
};

/** A resumed flat loop without the policy file stops on an empty pick, as the interactive loop does. */
const stopOnEmptyFlat = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  flat: FlatProgress,
): Promise<RebaseResult> => {
  const line = await stopOnPick(ctx, rc, index, flat);
  await assertDiffConfigValid(ctx, 'status');
  return { kind: 'empty', commit: line.oid, remaining: rc.todo.length - (index + 1) };
};

/** git unlinks REBASE_HEAD before each todo line. A stop writes it and leaves the loop, and a squash
 *  group writes it only when it closes the todo (`closeSquashGroup`), so one unlink before the first
 *  line is the same on-disk state. An empty todo leaves it, as the stop that ends a rebase does. */
const beginReplay = async (ctx: Context, todo: ReadonlyArray<unknown>): Promise<void> => {
  if (todo.length > 0) await deleteRebaseHead(ctx);
};

/**
 * A staged change survives `label` and a merge that changes nothing, so the check is carried to
 * the next pick; the index is measured there, so a `reset` that discarded the change passes it.
 * Ordinary picks pay nothing.
 */
const settleStagedCheck = async (
  ctx: Context,
  rc: ReplayContext,
  index: number,
  flat: FlatProgress,
): Promise<void> => {
  if (!flat.stagedCheckDue || rc.todo[index]?.action !== 'pick') return;
  await refuseDirtyIndexBeforePick(ctx, rc, { index, cur: flat.cur }, flat.rewritten);
  // Stryker disable next-line BooleanLiteral: equivalent — a pick that commits (a fast-forward included) re-arms the flag from its own outcome in advanceFlat; a dropped empty pick fires no hook and leaves the index equal to HEAD, as the check just measured it
  flat.stagedCheckDue = false;
};

/** Replay `rc.todo` from the detached HEAD `ourId`; stop on conflict, else finish. */
const replayFrom = async (
  ctx: Context,
  rc: ReplayContext,
  ourId: ObjectId,
  seed: ReplaySeed,
): Promise<RebaseResult> => {
  const flat: FlatProgress = {
    cur: ourId,
    applied: [...seed.applied],
    rewritten: [...seed.rewritten],
    // Stryker disable next-line BooleanLiteral: equivalent — the first pick is already checked by refuseDirtyIndexBeforePick before the loop; arming it only repeats a passing index check
    stagedCheckDue: false,
  };
  await refuseDirtyIndexBeforePick(ctx, rc, { index: 0, cur: ourId }, []);
  await beginReplay(ctx, rc.todo);
  for (let i = 0; i < rc.todo.length; i += 1) {
    await settleStagedCheck(ctx, rc, i, flat);
    await removeAutoMerge(ctx);
    const stop = await advanceFlat(
      ctx,
      rc,
      i,
      await replayLine(ctx, rc, {
        index: i,
        cur: flat.cur,
        stagedChangePossible: flat.stagedCheckDue,
        rewritten: flat.rewritten,
      }),
      flat,
    );
    if (stop !== undefined) return stop;
  }
  const { cur, applied, rewritten } = flat;
  await finishRebase(ctx, rc, cur);
  await firePostRewrite(ctx, rewritten);
  await deleteRewrittenRefs(ctx, [...rc.doneBefore, ...rc.todo]);
  await endRebaseState(ctx);
  return { kind: 'rebased', commits: applied };
};

/**
 * An interactive rebase always has todo work (the caller supplies it), so it is
 * never the no-op "up to date" case — pre-rebase fires.
 */
const startInteractive = async (
  ctx: Context,
  upstreamName: string,
  instructions: ReadonlyArray<RebaseInstruction>,
  sides: Omit<InteractivePlan, 'instructions'>,
): Promise<RebaseResult> => {
  await assertEverySourceLoadable(ctx);
  await firePreRebase(ctx, upstreamName);
  await assertCommitCleanupValued(ctx);
  return rebaseRunInteractive(ctx, { ...sides, instructions });
};

/** git's `--autostash` / `rebase.autostash`: stash a dirty tree before the rebase. */
const autostashIfWanted = async (
  ctx: Context,
  given: boolean | undefined,
): Promise<ObjectId | undefined> => {
  if (!(given ?? (await configuredAutostash(ctx, 'rebase')) ?? false)) return undefined;
  // git's `stash create` reads the basic diff config, so a dirty tree refuses before it is stashed.
  return createAutostash(ctx, () => assertDiffConfigValid(ctx, 'basic'));
};

/** End the rebase's state, then re-apply its autostash, as git's `apply_autostash` does. */
const endRebaseState = async (ctx: Context): Promise<void> => {
  const stash = await readAutostash(ctx);
  await clearRebaseState(ctx);
  if (stash !== undefined) await applyAutostash(ctx, stash);
};

const rebasingMerges = (mode: RebaseRunInput['rebaseMerges']): boolean =>
  mode !== undefined && mode !== false;

/** The todo: git's flattened picks, or its `--rebase-merges` script. */
const planTodo = async (
  ctx: Context,
  mode: RebaseRunInput['rebaseMerges'],
  range: RebaseReplayInput,
): Promise<ReadonlyArray<PlannedLine>> => {
  if (!rebasingMerges(mode)) return buildTodoEntries(ctx, await resolveRebaseReplay(ctx, range));
  const rebaseCousins = mode === 'rebase-cousins';
  return (await rebaseMergesTodo(ctx, { ...range, rebaseCousins })) as ReadonlyArray<PlannedLine>;
};

export const rebaseRun = async (
  ctx: Context,
  input: RebaseRunInput,
  { reflogAction }: RebaseInternalOptions = { reflogAction: REBASE_REFLOG_ACTION },
): Promise<RebaseResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'none',
    workTree: 'rebase',
    settingsFirst: true,
  });
  await assertNoRefusingMarker(ctx, 'rebase');
  const sides = await resolveRunSides(ctx, input);
  if (input.interactive !== undefined && rebasingMerges(input.rebaseMerges)) {
    throw invalidOption('rebaseMerges', 'interactive instructions cannot carry merges');
  }
  const stash = await autostashIfWanted(ctx, input.autostash);
  const preflight = await returningAutostash(ctx, stash, () => recordRun(ctx, input, sides, stash));
  if (preflight === undefined) return finishUpToDate(ctx, stash);
  if (input.interactive !== undefined) {
    const { branch, headCommit, upstream, onto, ontoName } = sides;
    const submoduleIgnores = preflight.modes;
    const interactiveSides = { branch, headCommit, upstream, onto, ontoName, submoduleIgnores };
    return startInteractive(ctx, sides.upstreamName, input.interactive, interactiveSides);
  }
  return startReplay(ctx, input.rebaseMerges, sides, { reflogAction, preflight });
};

interface RunOptions {
  readonly reflogAction: string;
  /** What the pre-flight read: the ignore modes kept for the run as git's process keeps them, and the staged gitlinks to carry. */
  readonly preflight: WorkTreePreflight;
}

/**
 * The checks of a start, up to the state file that names the autostash; `undefined` when a plain
 * run has nothing to replay or fast-forward. git fires pre-rebase only past that point.
 */
const recordRun = async (
  ctx: Context,
  input: RebaseRunInput,
  { onto, upstream, branchBase, headCommit: head }: RunSides,
  stash: ObjectId | undefined,
): Promise<WorkTreePreflight | undefined> => {
  if (stash !== undefined) {
    ctx.logger?.info?.(`Created autostash: ${await abbreviateObjectId(ctx, stash)}`);
  }
  const preflight = await cleanWorkTreePreflight(ctx, await treeOf(ctx, head));
  const isPlain = input.interactive === undefined;
  if (isPlain && (await canFastForward(ctx, { onto, upstream, head, branchBase }))) {
    await removeAutoMerge(ctx);
    return undefined;
  }
  await assertDiffConfigValid(ctx, 'basic');
  if (stash !== undefined) await writeAutostash(ctx, stash);
  return preflight;
};

/** git reads `commit.cleanup` when its sequencer starts, so a valueless key dies once work is due:
 *  after the autostash is recorded and `pre-rebase` has run, after `--continue`'s unstaged and unmerged checks, after
 *  `--skip`'s reset. */
const assertCommitCleanupValued = (ctx: Context): Promise<void> =>
  assertNoValuelessConfig(ctx, 'commit', undefined, ['cleanup']);

/** Both sides of a non-interactive run, named and resolved. */
interface RunSides {
  readonly branch: RefName | undefined;
  readonly headCommit: ObjectId;
  readonly upstreamName: string;
  readonly ontoName: string;
  readonly upstream: ObjectId;
  readonly onto: ObjectId;
  readonly branchBase: ObjectId | undefined;
}

const resolveRunSides = async (ctx: Context, input: RebaseRunInput): Promise<RunSides> => {
  const head = await readHeadRaw(ctx);
  const headCommit = head.kind === 'symbolic' ? await resolveHeadCommit(ctx, head.target) : head.id;
  const branch = branchRefFromHead(head);
  const upstreamName = previousCheckoutArg(input.upstream);
  const ontoName = input.onto ?? upstreamName;
  const sideNames = { upstreamName, ontoName, head: headCommit };
  const { upstream, onto, branchBase } = await resolveRebaseSides(ctx, sideNames);
  return { branch, headCommit, upstreamName, ontoName, upstream, onto, branchBase };
};

/** git's `finish_rebase`, which the merge backend's own pick loop never reaches. */
const finishUpToDate = async (ctx: Context, stash: ObjectId | undefined): Promise<RebaseResult> => {
  if (stash !== undefined) await applyAutostash(ctx, stash);
  return { kind: 'up-to-date' };
};

/** Fire pre-rebase, plan the todo, detach onto `onto` and replay it. */
const startReplay = async (
  ctx: Context,
  mode: RebaseRunInput['rebaseMerges'],
  sides: RunSides,
  { reflogAction, preflight }: RunOptions,
): Promise<RebaseResult> => {
  const { headCommit, upstream, onto } = sides;
  await assertEverySourceLoadable(ctx);
  await firePreRebase(ctx, sides.upstreamName);
  await assertCommitCleanupValued(ctx);
  const { hidesGitlink } = preflight.modes;
  const todo = await planTodo(ctx, mode, { upstream, head: headCommit, hidesGitlink });
  const carried = await gitlinksToCarry(ctx, headCommit, onto, preflight.carried);
  const header = await backupHeaderOf(ctx, upstream, headCommit, onto);
  const fresh = await freshStopOf(ctx, header, todo);
  const rc: ReplayContext = {
    branch: sides.branch,
    onto,
    reflogAction,
    origHead: headCommit,
    doneBefore: [],
    todo,
    fresh,
    redundantCommits: 'drop',
    onEmpty: 'drop',
    submoduleIgnores: preflight.modes,
  };
  await recordStart(ctx, rc, fresh, { done: [], todo });
  await detachHead(ctx, headCommit, onto, sides.ontoName, reflogAction, carried);
  return replayFrom(ctx, rc, onto, { applied: [], rewritten: [] });
};

/**
 * git writes the rebase's basic state before it checks `onto` out, so a `post-checkout` hook already
 * sees a rebase in progress. The lines are those the first stop would write; a later stop rewrites them.
 */
const recordStart = async (
  ctx: Context,
  start: Pick<ReplayContext, 'branch' | 'onto' | 'origHead' | 'redundantCommits'>,
  fresh: FreshStop,
  lines: {
    readonly done: ReadonlyArray<RebaseTodoLine>;
    readonly todo: ReadonlyArray<RebaseTodoLine>;
  },
): Promise<void> => {
  const { backup, mark } = fresh;
  await writeRebaseBegun(ctx, {
    headName: start.branch ?? 'detached HEAD',
    onto: start.onto,
    origHead: start.origHead,
    ...(lines.done.length > 0 ? { done: mark(lines.done) } : {}),
    todo: mark(lines.todo),
    backup,
    ...policyOf(start),
  });
};

const backupHeaderOf = async (
  ctx: Context,
  upstream: ObjectId,
  origHead: ObjectId,
  onto: ObjectId,
) => ({
  shortUpstream: await abbreviateObjectId(ctx, upstream),
  shortOrigHead: await abbreviateObjectId(ctx, origHead),
  shortOnto: await abbreviateObjectId(ctx, onto),
});

export interface RebaseAbortResult {
  readonly head: ObjectId;
  readonly headName: string;
}

/** The branch a stop's `head-name` names, or `undefined` for a detached rebase. */
const branchOf = (headName: string): RefName | undefined =>
  headName === 'detached HEAD' ? undefined : (headName as RefName);

/**
 * Resume the rebase after the conflicted commit was resolved: commit the resolved
 * index as the stopped commit (preserved author from `author-script`, current
 * committer, `rebase (continue)` reflog), then replay the remaining todo. An
 * index matching HEAD (resolution committed by hand, or resolved to HEAD) makes
 * no commit — HEAD stands in for the stopped commit, as in git.
 */
export const rebaseContinue = async (ctx: Context): Promise<RebaseResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'basic',
    workTree: 'rebase --continue',
    settingsFirst: true,
    order: 'after-eager',
  });
  const progress = await readRebaseProgress(ctx);
  if (progress === undefined) throw noOperationInProgress('rebase');
  assertNoFixupMessageFlag([...progress.done, ...progress.remaining]);
  await assertNothingUnstaged(ctx);
  await assertNothingUnmerged(ctx);
  await assertPrimarySourceLoadable(ctx);
  await assertCommitCleanupValued(ctx);
  await assertEverySourceLoadable(ctx);
  if (!progress.started) return continueNotStarted(ctx, progress);
  if (progress.rescheduled) return continueRescheduled(ctx, progress);
  const state = (await readRebaseState(ctx)) as RebaseState;
  if (isInteractiveState(state)) return rebaseContinueInteractive(ctx, state);
  return continueStop(ctx, state);
};

/**
 * Retry a pick git refused for a dirty index: `--continue` re-counts the todo (the pick
 * sits in `done` and in the live list), refuses while the index still differs from HEAD,
 * else replays the rescheduled pick and the rest.
 */
const continueRescheduled = async (
  ctx: Context,
  progress: RebaseProgress,
): Promise<RebaseResult> => {
  const total = progress.done.length + progress.remaining.length;
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/end`, `${total}\n`);
  const head = await resolveRef(ctx, HEAD);
  const staged = await stagedChangePaths(ctx, await treeOf(ctx, head));
  if (staged.length > 0) throw workingTreeDirty({ localChanges: staged, untracked: [] });
  return retryRescheduledPick(ctx, progress, head);
};

/** A todo that refused leaves no `done`: `--continue` parses the live todo again, then replays it from HEAD. */
const continueNotStarted = async (ctx: Context, progress: RebaseProgress): Promise<RebaseResult> =>
  continueRescheduled(ctx, await replanNotStarted(ctx, progress));

/** git's `--skip` hard-resets before its sequencer parses the todo, so a refusal leaves the tree reset. */
const skipNotStarted = async (ctx: Context, progress: RebaseProgress): Promise<RebaseResult> => {
  const head = await resolveRef(ctx, HEAD);
  await protectedResetWorktreeToCommit(ctx, head);
  await assertCommitCleanupValued(ctx);
  return retryRescheduledPick(ctx, await replanNotStarted(ctx, progress), head);
};

/** The live todo's commit lines, parsed as a start parses them: every fault refuses, nothing written. */
const replanNotStarted = async (
  ctx: Context,
  progress: RebaseProgress,
): Promise<RebaseProgress> => {
  if (await liveTodoHoldsNoLine(ctx)) throw rebaseTodoInvalid([]);
  const sourced = await readLiveTodoLines(ctx);
  const lines = commitLines(sourced.map(({ line }) => line));
  const parse = await parseTodoInstructions(
    ctx,
    lines.map(({ action, oid }) => ({ action, oid })),
    sourced.map(({ number }) => number),
  );
  if (parse.kind === 'faulty') throw rebaseTodoInvalid(parse.faults);
  const remaining = parse.planned.map(({ oid }, index) => {
    const line = lines[index]!;
    const text = sourceTextOf(line, oid);
    return { ...line, oid, ...(text === undefined ? {} : { text }) };
  });
  return { ...progress, remaining };
};

/** git replays label, reset and merge lines; the resume has no machinery for them, so it refuses rather than drop them. */
const commitLines = (lines: ReadonlyArray<RebaseTodoLine>): ReadonlyArray<RebaseTodoEntry> => {
  assertNoUnsupportedVerb(lines);
  const entries = lines.filter((line): line is RebaseTodoEntry => COMMIT_ACTIONS.has(line.action));
  if (entries.length !== lines.length) {
    throw invalidOption('interactive', 'interactive instructions cannot carry merges');
  }
  assertNoFixupMessageFlag(entries);
  return entries;
};

/** git runs `exec`, `break` and `update-ref` lines; the replay has no machinery for them, so it refuses rather than drop them. */
const assertNoUnsupportedVerb = (lines: ReadonlyArray<RebaseTodoLine>): void => {
  if (lines.some((line) => line.action === 'unsupported')) {
    throw invalidOption(
      'interactive',
      'interactive instructions cannot carry exec, break or update-ref',
    );
  }
};

/** git's `fixup -C` / `-c` take the folded commit's message; the replay has no such meld, so it refuses rather than keep the wrong one. */
const assertNoFixupMessageFlag = (lines: ReadonlyArray<RebaseTodoLine>): void => {
  if (lines.some((line) => 'fixupMessage' in line)) {
    throw invalidOption(
      'interactive',
      'interactive instructions cannot carry fixup -C or fixup -c',
    );
  }
};

/** The rescheduled pick sits in `done` and in the live todo; the retry replays it from the todo, which lists it in `done` once more as git does. */
const retryRescheduledPick = async (
  ctx: Context,
  progress: RebaseProgress,
  head: ObjectId,
): Promise<RebaseResult> => {
  const policy = await readRedundantCommitPolicy(ctx);
  const rc = { ...replayContextOf(ctx, progress, policy), doneBefore: progress.done };
  if (isInteractiveState(progress)) return retryInteractive(ctx, rc, head, progress);
  return replayFrom(ctx, rc, head, { applied: [], rewritten: await readRewrittenList(ctx) });
};

/** An interactive reschedule retries through the interactive loop, which stops on `edit` lines. */
const retryInteractive = async (
  ctx: Context,
  rc: ReplayContext,
  head: ObjectId,
  progress: RebaseProgress,
): Promise<RebaseResult> => {
  const ic: InteractiveContext = {
    branch: rc.branch,
    onto: rc.onto,
    origHead: rc.origHead,
    doneBefore: commitEntries(rc.doneBefore),
    todo: commitEntries(rc.todo),
    onEmpty: rc.onEmpty,
    submoduleIgnores: rc.submoduleIgnores,
  };
  if (progress.patchRefused) {
    return replayInteractive(ctx, ic, head, await resumedSeed(ctx, ic, progress, head));
  }
  const group = await reopenedMeldGroup(ctx);
  // The group's earlier members sit in `rewritten-pending`, not `rewritten-list`: they land on the group head.
  const held = (group?.pending ?? []).map((source) => [source, head] as const);
  return replayInteractive(ctx, ic, head, {
    applied: [],
    rewritten: [...(await readRewrittenList(ctx)), ...held],
    ...(group === undefined ? {} : { group }),
  });
};

/** The group a rescheduled squash/fixup member left open, the member included: git's retry
 *  appends it to the template again, so a squash message carries it twice. A refused pick
 *  leaves no group markers, so it reopens none. */
const reopenedMeldGroup = async (ctx: Context): Promise<MeldGroup | undefined> => {
  const current = await readCurrentFixups(ctx);
  const pending = await readRewrittenPending(ctx);
  const squash = await readMessageSquash(ctx);
  if (current === undefined || pending === undefined || squash === undefined) return undefined;
  return meldGroupOf(ctx, { fixups: current, pending, squash });
};

/** The open group over the given members, whose base message is the first one `message-squash` holds. */
const meldGroupOf = async (
  ctx: Context,
  open: {
    readonly fixups: ReadonlyArray<CurrentFixup>;
    readonly pending: ReadonlyArray<ObjectId>;
    readonly squash: string;
  },
): Promise<MeldGroup | undefined> => {
  const baseMessage = firstCommitMessage(open.squash);
  if (baseMessage === undefined) return undefined;
  const members = await Promise.all(
    open.fixups.map(async ({ action, oid }) => ({
      message: (await readCommitData(ctx, oid)).message,
      skip: action === 'fixup',
    })),
  );
  return {
    baseMessage,
    members,
    fixups: [...open.fixups],
    pending: [...open.pending],
    inline: undefined,
  };
};

/** git's `--skip` hard-resets to HEAD (dropping the staged change) and retries the rescheduled pick. */
const skipRescheduled = async (ctx: Context, progress: RebaseProgress): Promise<RebaseResult> => {
  const head = await resolveRef(ctx, HEAD);
  await protectedResetWorktreeToCommit(ctx, head);
  await assertCommitCleanupValued(ctx);
  return retryRescheduledPick(ctx, progress, head);
};

/** Commit the resolved stop (unless it matches HEAD) and replay the rest of the todo. */
const continueStop = async (ctx: Context, state: RebaseState): Promise<RebaseResult> => {
  const tree = await writeContinuedIndex(ctx);
  const stopped = stoppedCommit(state);
  const currentHead = await resolveRef(ctx, HEAD);
  const rc = replayContextOf(ctx, state, await readRedundantCommitPolicy(ctx));
  const rewrittenBefore = await readRewrittenList(ctx);
  const mergeParents = (await readMergeHeads(ctx)) ?? [];
  const created = await commitResolution(ctx, state, tree, { head: currentHead, mergeParents });
  const resumeAt = created ?? currentHead;
  return replayFrom(ctx, rc, resumeAt, {
    applied: created === undefined ? [] : [{ source: stopped, created }],
    rewritten: [...rewrittenBefore, [stopped, resumeAt] as const],
  });
};

/** The resolution commit, or `undefined` when the index matches HEAD, a pending
 *  merge included — HEAD then stands in for the stopped commit. */
const commitResolution = async (
  ctx: Context,
  state: RebaseState,
  tree: ObjectId,
  parents: { readonly head: ObjectId; readonly mergeParents: ReadonlyArray<ObjectId> },
): Promise<ObjectId | undefined> => {
  if (await treeMatchesCommit(ctx, tree, parents.head)) {
    await concludeCleanStop(ctx, parents.mergeParents);
    return undefined;
  }
  const resolutionId = await commitStoppedResolution(ctx, state, tree, parents);
  await concludeStopCommit(ctx);
  return resolutionId;
};

/** A stop resolved to HEAD's own tree commits nothing; its MERGE_MSG and CHERRY_PICK_HEAD go
 *  with any pending MERGE_HEAD, while MERGE_MODE and AUTO_MERGE stay, as in git. */
const concludeCleanStop = async (
  ctx: Context,
  mergeParents: ReadonlyArray<ObjectId>,
): Promise<void> => {
  if (mergeParents.length > 0) await ctx.fs.rm(`${ctx.layout.gitDir}/MERGE_HEAD`);
  await clearMergeMsg(ctx);
  await clearCherryPickHead(ctx);
};

/** git's `has_unstaged_changes` gate: a tracked file changed but not staged stops `--continue`. */
const assertNothingUnstaged = async (ctx: Context): Promise<void> => {
  const unstaged = await unstagedChangePaths(ctx);
  if (unstaged.length > 0) throw workingTreeDirty({ localChanges: unstaged, untracked: [] });
};

/** The same gate's unmerged half: a path still conflicted stops `--continue` before its
 *  sequencer reads any config. */
const assertNothingUnmerged = async (ctx: Context): Promise<void> =>
  rejectUnmergedIndex((await readIndex(ctx)).entries);

const replayContextOf = (
  ctx: Context,
  state: Pick<RebaseProgress, 'headName' | 'onto' | 'origHead' | 'done' | 'remaining'>,
  onEmpty: RedundantCommitPolicy,
): ReplayContext => ({
  reflogAction: REBASE_REFLOG_ACTION,
  branch: branchOf(state.headName),
  onto: state.onto,
  origHead: state.origHead,
  doneBefore: state.done,
  todo: state.remaining,
  onEmpty,
  submoduleIgnores: submoduleIgnoreModes(ctx),
});

const STRIPPED: EditorCleaning = { cleanup: 'strip' };

/** git's `--continue` commit runs `prepare-commit-msg` (source `message`) over the stop's message
 *  and returns the cleaned result; `--no-verify` semantics skip `commit-msg`. */
const commitResolutionMessage = (
  ctx: Context,
  text: string,
  source: PrepareCommitMsgSource = 'message',
  cleaning: EditorCleaning = STRIPPED,
): Promise<string> =>
  applyCommitMessageHooks(ctx, text, {
    source,
    noVerify: true,
    allowEmptyMessage: false,
    ...cleaning,
  });

/** Commit the staged resolution as the stopped commit (its author, the current
 *  committer, its comment-stripped message) on top of HEAD. */
const commitStoppedResolution = async (
  ctx: Context,
  state: RebaseState,
  tree: ObjectId,
  {
    head,
    mergeParents,
  }: { readonly head: ObjectId; readonly mergeParents: ReadonlyArray<ObjectId> },
): Promise<ObjectId> => {
  await assertDiffConfigValid(ctx, 'status');
  const message = await commitResolutionMessage(ctx, state.message);
  const created = await commitAndAdvance(ctx, {
    tree,
    parent: head,
    mergeParents,
    expected: head,
    author: state.author,
    message,
    reflog: rebaseContinueReflog(subjectLine(message)),
  });
  await runInformationalHook(ctx, 'post-commit');
  // `git commit` ends whatever merge state is pending, a stopped `merge -C` included.
  await removeCommittedState(ctx);
  return created;
};

/** git's `is_clean`: a staged index equal to HEAD's tree leaves nothing to
 *  commit — the caller committed the resolution, or resolved to HEAD. */
const treeMatchesCommit = async (
  ctx: Context,
  tree: ObjectId,
  commitId: ObjectId,
): Promise<boolean> => (await readCommitData(ctx, commitId)).tree === tree;

/** Drop the conflicted commit (hard-reset to the last good pick) and replay the rest. */
export const rebaseSkip = async (ctx: Context): Promise<RebaseResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'basic',
    workTree: 'rebase --skip',
    settingsFirst: true,
    order: 'after-eager',
  });
  const progress = await readRebaseProgress(ctx);
  if (progress === undefined) throw noOperationInProgress('rebase');
  assertNoFixupMessageFlag([...progress.done, ...progress.remaining]);
  await assertEverySourceLoadable(ctx);
  if (!progress.started) return skipNotStarted(ctx, progress);
  if (progress.rescheduled) return skipRescheduled(ctx, progress);
  const state = (await readRebaseState(ctx)) as RebaseState;
  if (isInteractiveState(state)) return rebaseSkipInteractive(ctx, state);
  const currentHead = await resetSkippedStop(ctx);
  // git's continue records the skipped commit as rewritten to HEAD.
  const skipped = [stoppedCommit(state), currentHead] as const;
  const policy = await readRedundantCommitPolicy(ctx);
  return replayFrom(ctx, replayContextOf(ctx, state, policy), currentHead, {
    applied: [],
    rewritten: [...(await readRewrittenList(ctx)), skipped],
  });
};

/** git's skip is `reset --hard` to HEAD plus dropping the stop's markers; only then does its
 *  sequencer read `commit.cleanup`, so a valueless key dies on the reset stop. */
const resetSkippedStop = async (ctx: Context): Promise<ObjectId> => {
  const head = await resolveRef(ctx, HEAD);
  await protectedResetWorktreeToCommit(ctx, head);
  await removeBranchState(ctx, 'silent');
  await assertCommitCleanupValued(ctx);
  return head;
};

/**
 * Abort the rebase: hard-reset the working tree + index to the pre-rebase tip,
 * reattach `head-name`, record git's `rebase (abort): returning to <name>` reflog
 * (the branch never moved during the replay, so it gets no entry), clear state.
 */
export const rebaseAbort = async (ctx: Context): Promise<RebaseAbortResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'none',
    workTree: 'rebase --abort',
    settingsFirst: true,
  });
  const state = await readRebaseProgress(ctx);
  if (state === undefined) throw noOperationInProgress('rebase');
  const branch = branchOf(state.headName);
  const head = await readHeadRaw(ctx);
  const attached = head.kind === 'symbolic' && head.target === branch;
  const currentHead = await resolveRef(ctx, HEAD);
  await protectedResetWorktreeToCommit(ctx, state.origHead);
  await returnHeadFromRebase(ctx, { branch, origHead: state.origHead, currentHead, attached });
  await removeBranchState(ctx, 'silent');
  await deleteRewrittenRefs(ctx, state.done);
  await deleteRebaseHead(ctx);
  await endRebaseState(ctx);
  return { head: state.origHead, headName: state.headName };
};

/** A branch rebase reattaches HEAD to the ref (`returning to <branch>`); a
 *  detached rebase moves HEAD back to the original oid (`returning to <oid>`). A HEAD still
 *  on the branch, as a todo whose revision died git's parser leaves it, is first reset to the
 *  original tip, which logs on HEAD and on a branch that moved. */
const returnHeadFromRebase = async (ctx: Context, heads: AbortHeads): Promise<void> => {
  const { branch, origHead } = heads;
  const returning = (oldId: ObjectId): ReflogAppend => ({
    oldId,
    newId: origHead,
    message: rebaseAbortReturningTo(branch ?? origHead),
  });
  const reset =
    heads.attached && branch !== undefined ? resetAttached(branch, heads, returning) : [];
  await getRefStore(ctx).applyRefUpdates([...reset, returnedHead(heads, returning)]);
};

interface AbortHeads {
  readonly branch: RefName | undefined;
  readonly origHead: ObjectId;
  readonly currentHead: ObjectId;
  readonly attached: boolean;
}

const returnedHead = (
  heads: AbortHeads,
  returning: (oldId: ObjectId) => ReflogAppend,
): RefUpdate => {
  const { branch, origHead, currentHead, attached } = heads;
  if (branch === undefined) {
    return { kind: 'set', name: HEAD, id: origHead, reflog: returning(currentHead) };
  }
  const reflog = returning(attached ? origHead : currentHead);
  return { kind: 'setSymbolic', name: HEAD, target: branch, reflog };
};

const resetAttached = (
  branch: RefName,
  heads: { readonly origHead: ObjectId; readonly currentHead: ObjectId },
  returning: (oldId: ObjectId) => ReflogAppend,
): ReadonlyArray<RefUpdate> => [
  ...(heads.currentHead === heads.origHead
    ? []
    : [
        {
          kind: 'set',
          name: branch,
          id: heads.origHead,
          reflog: returning(heads.currentHead),
        } as const,
      ]),
  { kind: 'reflogOnly', name: HEAD, reflog: returning(heads.currentHead) },
];

// ── interactive (`rebase -i`) ───────────────────────────────────────────────

/** A resolved interactive instruction threaded through the replay. */
interface PlannedInstruction {
  readonly action: RebaseTodoAction;
  readonly oid: ObjectId;
  readonly subject?: string;
  /** reword/squash message override. */
  readonly message?: string;
  /** The line as a resumed todo held it, kept for the `done` and todo files git copies verbatim. */
  readonly text?: string;
}

interface InteractivePlan {
  readonly instructions: ReadonlyArray<RebaseInstruction>;
  readonly branch: RefName | undefined;
  readonly headCommit: ObjectId;
  readonly upstream: ObjectId;
  readonly onto: ObjectId;
  readonly ontoName: string;
  readonly submoduleIgnores: SubmoduleIgnoreModes;
}

/** git's get_oid on a todo revision: a full-width hex is taken as is, anything else is evaluated. */
const todoLineId = async (ctx: Context, revision: string): Promise<ObjectId> =>
  isOid(revision, ctx.hashConfig) ? (revision as ObjectId) : evaluateRevision(ctx, revision);

type TodoFaultDetail =
  | { readonly reason: 'unresolvable' | 'missing-object' | 'merge-commit' | 'no-previous-commit' }
  | { readonly reason: 'not-a-commit'; readonly type: ObjectType };

interface TodoFault {
  readonly kind: 'fault';
  readonly detail: TodoFaultDetail;
}

type TodoLineVerdict = { readonly kind: 'commit'; readonly id: ObjectId } | TodoFault;

const todoFault = (detail: TodoFaultDetail): TodoFault => ({ kind: 'fault', detail });

/** A todo revision's object id, or the fault git's parser reports for a name that resolves to nothing. */
const resolveTodoId = async (ctx: Context, revision: string): Promise<ObjectId | TodoFault> => {
  try {
    return await todoLineId(ctx, revision);
  } catch (error) {
    if (namesNoObject(error)) return todoFault({ reason: 'unresolvable' });
    throw error;
  }
};

/** A todo revision's peeled object: a commit, or the fault git's parser reports for it — any object it cannot read, absent or corrupt, is a faulty line. */
const todoLineCommit = async (ctx: Context, revision: string): Promise<TodoLineVerdict> => {
  const id = await resolveTodoId(ctx, revision);
  if (typeof id !== 'string') return id;
  try {
    const peeled = await peelChain(ctx, id, readObject, tagHop);
    if (peeled.result.type === 'commit') return { kind: 'commit', id: peeled.id };
    return todoFault({ reason: 'not-a-commit', type: peeled.result.type });
  } catch (error) {
    if (error instanceof TsgitError) return todoFault({ reason: 'missing-object' });
    throw error;
  }
};

const TODO_WHITESPACE = /[ \t\n\v\f\r\0]/;

/** A todo line carries its revision as the first whitespace-delimited word, and git's todo parser stops at a NUL, so no other revision can reach a todo file. */
const assertSingleWordRevision = (inst: RebaseInstruction, index: number): void => {
  if (inst.oid === '' || TODO_WHITESPACE.test(inst.oid)) {
    throw invalidOption(
      'interactive',
      `instruction ${index + 1} revision must be one word without whitespace`,
    );
  }
};

const assertReword = (inst: RebaseInstruction): void => {
  if (inst.action === 'reword' && inst.message === undefined) {
    throw invalidOption('interactive', 'reword requires a message (no editor in a library)');
  }
  if (
    (inst.action === 'reword' || inst.action === 'squash') &&
    inst.message !== undefined &&
    sanitizeMessage(inst.message, { allowEmpty: true }) === ''
  ) {
    throw invalidOption('interactive', `${inst.action} message must not be empty`);
  }
};

/**
 * The refusals a library has no editor to repair, surfaced before any state
 * change: an empty list, a revision that is not one word, a reword without a
 * message and an empty reword/squash message.
 */
const assertInstructionsWellFormed = (instructions: ReadonlyArray<RebaseInstruction>): void => {
  if (instructions.length === 0) throw invalidOption('interactive', 'nothing to do');
  for (const [index, inst] of instructions.entries()) {
    assertSingleWordRevision(inst, index);
    assertReword(inst);
  }
};

const plannedOf = (
  inst: RebaseInstruction,
  id: ObjectId,
  data: CommitData,
): PlannedInstruction => ({
  action: inst.action,
  oid: id,
  subject: subjectLine(data.message),
  // Stryker disable next-line ConditionalExpression: equivalent — forcing this to `true` spreads `{ message: undefined }`, and every downstream reader (`inst.message ?? …`, `inst.message !== undefined`) treats an explicit `undefined` exactly like an absent key.
  ...(inst.message !== undefined ? { message: inst.message } : {}),
});

type TodoParse =
  | { readonly kind: 'parsed'; readonly planned: ReadonlyArray<PlannedInstruction> }
  | { readonly kind: 'faulty'; readonly faults: ReadonlyArray<RebaseTodoFault> };

const MELD_ACTIONS: ReadonlySet<RebaseTodoAction> = new Set(['squash', 'fixup']);

/** The merge fault git's parser reports for a line that resolved to a commit: a `drop` accepts a merge. */
const commitLineFault = (inst: RebaseInstruction, data: CommitData): TodoFaultDetail | undefined =>
  data.parents.length > 1 && inst.action !== 'drop' ? { reason: 'merge-commit' } : undefined;

type TodoLineOutcome =
  { readonly kind: 'planned'; readonly planned: PlannedInstruction } | TodoFault;

const classifyTodoLine = async (
  ctx: Context,
  inst: RebaseInstruction,
): Promise<TodoLineOutcome> => {
  const verdict = await todoLineCommit(ctx, inst.oid);
  if (verdict.kind === 'fault') return verdict;
  const data = await readCommitData(ctx, verdict.id);
  const detail = commitLineFault(inst, data);
  if (detail !== undefined) return todoFault(detail);
  return { kind: 'planned', planned: plannedOf(inst, verdict.id, data) };
};

const faultAt = (
  line: number,
  inst: RebaseInstruction,
  detail: TodoFaultDetail,
): RebaseTodoFault => ({ line, action: inst.action, revision: inst.oid, ...detail });

/** git's todo-list parser: every line, every fault, no throw. A fault is numbered by the
 *  line's place in the todo file when the caller read one, else by its place in the list. */
const parseTodoInstructions = async (
  ctx: Context,
  instructions: ReadonlyArray<RebaseInstruction>,
  fileLines: ReadonlyArray<number> = instructions.map((_, index) => index + 1),
): Promise<TodoParse> => {
  const planned: PlannedInstruction[] = [];
  const faults: RebaseTodoFault[] = [];
  let opened = false;
  for (const [index, inst] of instructions.entries()) {
    const classified = await classifyTodoLine(ctx, inst);
    const meldsIntoNothing = MELD_ACTIONS.has(inst.action) && !opened;
    const outcome =
      classified.kind === 'planned' && meldsIntoNothing
        ? todoFault({ reason: 'no-previous-commit' })
        : classified;
    if (outcome.kind === 'fault') {
      faults.push(faultAt(fileLines[index]!, inst, outcome.detail));
      continue;
    }
    planned.push(outcome.planned);
    opened = opened || inst.action !== 'drop';
  }
  return faults.length > 0 ? { kind: 'faulty', faults } : { kind: 'parsed', planned };
};

/** Count the leading run of `pick` instructions that linearly continue from
 *  `onto` — git's `skip_unnecessary_picks` fold into the `rebase (start)` entry. */
const leadingFold = async (
  ctx: Context,
  todo: ReadonlyArray<PlannedInstruction>,
  onto: ObjectId,
): Promise<number> => {
  let head = onto;
  let count = 0;
  while (count < todo.length && todo[count]!.action === 'pick') {
    const cData = await readCommitData(ctx, todo[count]!.oid);
    if (cData.parents[0] !== head) break;
    head = todo[count]!.oid;
    count += 1;
  }
  return count;
};

/** Detach HEAD at the folded position and record a single `rebase (start)`. */
const detachInteractive = async (
  ctx: Context,
  fromHead: ObjectId,
  ontoName: string,
  foldedHead: ObjectId,
): Promise<void> => {
  await checkoutOntoOrEnd(ctx, foldedHead);
  await writeOrigHead(ctx, fromHead);
  await getRefStore(ctx).applyRefUpdates([
    {
      kind: 'set',
      name: HEAD,
      id: foldedHead,
      reflog: { oldId: fromHead, newId: foldedHead, message: rebaseStartCheckout(ontoName) },
    },
  ]);
  await firePostCheckoutAtStart(ctx, fromHead, foldedHead);
};

/** Fast-forward the detached HEAD onto `target` (kept verbatim — its first parent
 *  is the current HEAD), recording git's `rebase: fast-forward`. */
const fastForwardOnto = async (
  ctx: Context,
  target: ObjectId,
  reflog: string,
): Promise<FastForwardOutcome> => {
  const from = await resolveRef(ctx, HEAD);
  const checkout = await attemptCheckoutWorktreeToCommit(ctx, target);
  if (checkout.kind === 'refused') return checkout;
  await getRefStore(ctx).applyRefUpdates([
    {
      kind: 'set',
      name: HEAD,
      id: target,
      reflog: { oldId: from, newId: target, message: reflog },
    },
  ]);
  return { kind: 'moved' };
};

/** Create a replayed commit and advance the detached HEAD to it. `parent` is the
 *  new commit's first parent — `undefined` when the commit being replaced has a
 *  masked/empty parent list (a shallow boundary behaves as a root commit, so its
 *  replacement is a root commit too); `expected` is the current HEAD (which
 *  `parent` and `expected` differ for a reword amend, where the produced commit
 *  sits between). */
const commitAndAdvance = async (
  ctx: Context,
  spec: {
    readonly tree: ObjectId;
    readonly parent: ObjectId | undefined;
    /** The merged heads of a recreated merge, its parents after `parent`. */
    readonly mergeParents?: ReadonlyArray<ObjectId>;
    readonly expected: ObjectId;
    readonly author: CommitData['author'];
    readonly message: string;
    readonly reflog: string;
    /** An amend's headers carried from the commit it replaces. */
    readonly carried?: ReadonlyArray<ExtraHeader>;
  },
): Promise<ObjectId> => {
  const committer = await resolveCurrentIdentity(ctx);
  const commit = {
    tree: spec.tree,
    parents: [spec.parent, ...(spec.mergeParents ?? [])].filter((p) => p !== undefined),
    author: spec.author,
    committer,
    message: spec.message,
  };
  const created = await createCommitWithStoredHeaders(ctx, commit, spec.carried ?? []);
  await updateRef(ctx, HEAD, created, { expected: spec.expected, reflogMessage: spec.reflog });
  return created;
};

/** One processed instruction's outcome. `created` is the final replayed oid;
 *  `edit-stop` means the commit was produced and the rebase pauses for amending. */
type Step =
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | { readonly kind: 'advanced'; readonly created: ObjectId }
  | { readonly kind: 'edit-stop'; readonly created: ObjectId }
  | { readonly kind: 'empty' }
  | HookRefused
  | PickRefused
  | WorktreeRefusal;

/** A hook refused the reworded message: HEAD is at the `created` pick. */
interface HookRefused {
  readonly kind: 'hook-refused';
  readonly created: ObjectId;
  readonly error: TsgitError;
}

/** A hook refused the pick's own commit, before any commit was made: HEAD is unmoved. */
type PickRefused = { readonly kind: 'pick-refused'; readonly error: TsgitError };

type Produced =
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | { readonly kind: 'committed'; readonly created: ObjectId }
  | { readonly kind: 'empty' }
  | PickRefused
  | WorktreeRefusal;

const fastForwardProduced = async (ctx: Context, target: ObjectId): Promise<Produced> => {
  const moved = await fastForwardOnto(ctx, target, REBASE_FAST_FORWARD);
  return moved.kind === 'refused' ? moved : { kind: 'committed', created: target };
};

/** Produce a commit onto HEAD: fast-forward when its parent is HEAD (oid kept,
 *  `rebase: fast-forward`), else a 3-way cherry-pick committed with `reflog`. */
const produceOnto = async (
  ctx: Context,
  inst: PlannedInstruction,
  cData: CommitData,
  head: ObjectId,
  reflog: (subject: string) => string,
  policy: PickPolicy,
): Promise<Produced> => {
  await clearLeftoverPickState(ctx);
  if (cData.parents[0] === head) return fastForwardProduced(ctx, inst.oid);
  const outcome = await mergeUnderLock(ctx, inst.oid, cData, head, policy.fresh?.known);
  if (outcome.kind !== 'clean') return outcome;
  if (await becameEmpty(ctx, outcome, cData, policy.onEmpty)) return { kind: 'empty' };
  const picked = await hookRefusal(() => pickMessage(ctx, cData.message));
  if (picked.kind === 'refused') return { kind: 'pick-refused', error: picked.error };
  const created = await commitAndAdvance(ctx, {
    tree: outcome.mergedTree,
    parent: head,
    expected: head,
    author: cData.author,
    message: picked.value,
    reflog: reflog(subjectLine(picked.value)),
  });
  await runInformationalHook(ctx, 'post-commit');
  return { kind: 'committed', created };
};

/** `pick`: produce the commit verbatim (fast-forward or `rebase (pick)`). */
const stepPick = async (
  ctx: Context,
  inst: PlannedInstruction,
  cData: CommitData,
  head: ObjectId,
  policy: PickPolicy,
): Promise<Step> => {
  const produced = await produceOnto(ctx, inst, cData, head, rebasePickReflog, policy);
  if (produced.kind !== 'committed') return produced;
  return { kind: 'advanced', created: produced.created };
};

/** `edit`: produce the commit, then pause for amending (`amend` marker written). */
const stepEdit = async (
  ctx: Context,
  inst: PlannedInstruction,
  cData: CommitData,
  head: ObjectId,
  policy: PickPolicy,
): Promise<Step> => {
  const produced = await produceOnto(ctx, inst, cData, head, rebaseEditReflog, policy);
  if (produced.kind !== 'committed') return produced;
  return { kind: 'edit-stop', created: produced.created };
};

/**
 * `reword`: produce the commit (fast-forward or a 3-way cherry-pick labelled
 * `rebase (reword): <orig>`), then amend its message to the supplied one
 * (`rebase (reword): <new>`) — git's two-step reword. A `reword` reached on a
 * resume carries no message (not persisted across a stop), so it keeps the
 * original — see the design's cross-stop-message note.
 */
const stepReword = async (
  ctx: Context,
  inst: PlannedInstruction,
  cData: CommitData,
  head: ObjectId,
  policy: PickPolicy,
): Promise<Step> => {
  const produced = await produceOnto(ctx, inst, cData, head, rebaseRewordReflog, policy);
  if (produced.kind !== 'committed') return produced;
  const amended = await hookRefusal(() => amendMessage(ctx, produced.created, inst.message));
  if (amended.kind === 'refused') {
    return { kind: 'hook-refused', created: produced.created, error: amended.error };
  }
  return { kind: 'advanced', created: amended.value };
};

/** git's second reword step: amend `produced` to carry the supplied message, or the picked one on a
 *  resume, through git's commit hooks (`rebase (reword): <new>`). */
const amendMessage = async (
  ctx: Context,
  produced: ObjectId,
  supplied: string | undefined,
): Promise<ObjectId> => {
  const producedData = await readCommitData(ctx, produced);
  const ran = await runPreCommitHook(ctx, false);
  const message = await rewordMessage(ctx, producedData.message, supplied);
  const created = await commitAndAdvance(ctx, {
    tree: ran ? await indexTreeAfterHook(ctx) : producedData.tree,
    parent: producedData.parents[0],
    expected: produced,
    author: producedData.author,
    message,
    reflog: rebaseRewordReflog(subjectLine(message)),
    carried: amendedExtraHeaders(producedData.extraHeaders),
  });
  await runInformationalHook(ctx, 'post-commit');
  await fireAmendRewrite(ctx, produced, created);
  return created;
};

const rewordMessage = (
  ctx: Context,
  picked: string,
  supplied: string | undefined,
): Promise<string> =>
  applyCommitMessageHooks(ctx, picked, {
    source: 'commit',
    noVerify: false,
    allowEmptyMessage: false,
    // Stryker disable next-line BooleanLiteral: equivalent — assertInstructionsWellFormed refuses an empty reword message up front, so the supplied text is never empty here
    ...(supplied === undefined ? {} : { edited: sanitizeMessage(supplied, { allowEmpty: false }) }),
  });

const stepInstruction = (
  ctx: Context,
  inst: PlannedInstruction,
  cData: CommitData,
  head: ObjectId,
  policy: PickPolicy,
): Promise<Step> => {
  if (inst.action === 'reword') return stepReword(ctx, inst, cData, head, policy);
  if (inst.action === 'edit') return stepEdit(ctx, inst, cData, head, policy);
  return stepPick(ctx, inst, cData, head, policy);
};

/** The replay context. `doneBefore` are the instructions completed before this
 *  loop (the folded prefix on a fresh run, the resolved prefix on a resume); a
 *  re-stop's `done` prepends them. `fresh` is set on the fresh run only. */
interface InteractiveContext {
  readonly branch: RefName | undefined;
  readonly onto: ObjectId;
  readonly origHead: ObjectId;
  readonly doneBefore: ReadonlyArray<PlannedInstruction>;
  readonly todo: ReadonlyArray<PlannedInstruction>;
  readonly fresh?: FreshStop;
  /** Set by an interactive start only: git's `rebase -i` default writes no policy file. */
  readonly redundantCommits?: RedundantCommitPolicy;
  /** What the loop does with a pick that became empty: a start stops, a resume reads git's policy file. */
  readonly onEmpty: RedundantCommitPolicy;
  readonly submoduleIgnores: SubmoduleIgnoreModes;
}

/** What producing one interactive line reads from its run. */
type PickPolicy = Pick<InteractiveContext, 'onEmpty' | 'fresh'>;

interface StopFields {
  readonly stoppedSha: ObjectId;
  readonly author: CommitData['author'];
  readonly message: string;
  readonly cData: CommitData;
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
  readonly amend?: ObjectId;
  readonly currentFixups?: ReadonlyArray<{
    readonly action: 'squash' | 'fixup';
    readonly oid: ObjectId;
  }>;
  readonly rewrittenPending?: ReadonlyArray<ObjectId>;
  readonly messageSquash?: string;
  readonly messageFixup?: string;
  readonly mergeMsg?: string;
  readonly cherryPickHead?: ObjectId;
  readonly squashMsg?: string;
}

/** Persist a byte-faithful interactive stop. `done` is `doneBefore` + the
 *  instructions up to and including the stopped one; `remaining` is the rest. */
const persistInteractiveStop = async (
  ctx: Context,
  ic: InteractiveContext,
  stopIndex: number,
  fields: StopFields,
): Promise<void> => {
  const patch = await renderCommitPatch(ctx, fields.cData, ic.submoduleIgnores);
  const stop: WholeStop = {
    headName: ic.branch ?? 'detached HEAD',
    onto: ic.onto,
    origHead: ic.origHead,
    ...freshStopLines(
      ic,
      [...ic.doneBefore, ...ic.todo.slice(0, stopIndex + 1)],
      ic.todo.slice(stopIndex + 1),
    ),
    stoppedSha: fields.stoppedSha,
    stoppedAuthor: fields.author,
    message: fields.message,
    rewritten: fields.rewritten,
    patch: patch.text,
    ...policyOf(ic),
    ...optionalStopFields(fields),
  };
  await writeStopOrRefuse(ctx, stop, patch, fields);
};

/** The stop fields only some stops carry, each present only when set. */
const optionalStopFields = (fields: StopFields) => ({
  // Stryker disable next-line ConditionalExpression: equivalent — when the field is `undefined`, forcing this to `true` spreads `{ amend: undefined }`, which `writeRebaseStop` skips exactly like the `{}` branch.
  ...(fields.amend !== undefined ? { amend: fields.amend } : {}),
  // Stryker disable next-line ConditionalExpression: equivalent — when the field is `undefined`, forcing this to `true` spreads `{ currentFixups: undefined }`, which `writeRebaseStop` skips exactly like the `{}` branch.
  ...(fields.currentFixups !== undefined ? { currentFixups: fields.currentFixups } : {}),
  // Stryker disable next-line ConditionalExpression: equivalent — when the field is `undefined`, forcing this to `true` spreads `{ rewrittenPending: undefined }`, which `writeRebaseStop` skips exactly like the `{}` branch.
  ...(fields.rewrittenPending !== undefined ? { rewrittenPending: fields.rewrittenPending } : {}),
  // Stryker disable next-line ConditionalExpression: equivalent — when the field is `undefined`, forcing this to `true` spreads `{ messageSquash: undefined }`, which `writeRebaseStop` skips exactly like the `{}` branch.
  ...(fields.messageSquash !== undefined ? { messageSquash: fields.messageSquash } : {}),
  ...(fields.messageFixup !== undefined ? { messageFixup: fields.messageFixup } : {}),
  ...(fields.mergeMsg !== undefined ? { mergeMsg: fields.mergeMsg } : {}),
});

/** git keeps the group base's message in `message-fixup` until a squash joins the group. */
const fixupOnlyMessage = (
  members: ReadonlyArray<{ readonly action: 'squash' | 'fixup' }>,
  baseMessage: string,
): { readonly messageFixup?: string } =>
  members.every((member) => member.action === 'fixup') ? { messageFixup: baseMessage } : {};

/** Whether the instruction at `index + 1` continues a squash/fixup group. */
const meldContinues = (todo: ReadonlyArray<PlannedInstruction>, index: number): boolean => {
  const next = todo[index + 1];
  return next !== undefined && (next.action === 'squash' || next.action === 'fixup');
};

/** The squash/fixup group threaded through the replay; each meld hands on a new one. */
interface MeldGroup {
  /** The group's base commit's original message (the `# 1st commit message`). */
  readonly baseMessage: string;
  /** Each melded member, kept (squash) or skipped (fixup), for the template. */
  readonly members: ReadonlyArray<CombinedMessageEntry>;
  /** The melded members' verbs + oids, for `current-fixups`. */
  readonly fixups: ReadonlyArray<{ readonly action: 'squash' | 'fixup'; readonly oid: ObjectId }>;
  /** The oids folded so far (base + members), for `rewritten-pending`. */
  readonly pending: ReadonlyArray<ObjectId>;
  /** The latest squash member's explicit combined message, if any. */
  readonly inline: string | undefined;
}

const conflictResult = (
  source: ObjectId,
  conflicts: ReadonlyArray<MergeConflict>,
  remaining: number,
): RebaseResult => ({
  kind: 'conflict',
  commit: source,
  conflicts: toConflictList(conflicts),
  remaining,
});

interface ReplaySeed {
  readonly applied: ReadonlyArray<RebasedCommit>;
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
  /** The meld group a rescheduled member reopens; absent, the replay opens one on HEAD. */
  readonly group?: MeldGroup;
}

/** Meld a squash/fixup member into the group commit at HEAD: recommit HEAD's
 *  parent with HEAD's tree + the member's changes, under the running (or, at the
 *  group end, the cleaned) combined message. Returns the new group commit. */
type MeldOutcome =
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | {
      readonly kind: 'committed';
      readonly created: ObjectId;
      readonly message: string;
      readonly group: MeldGroup;
    }
  | { readonly kind: 'empty' }
  | { readonly kind: 'dropped' }
  | { readonly kind: 'hook-refused'; readonly error: TsgitError }
  | WorktreeRefusal;

/** git amends the group commit with the empty-commit check on: a meld that lands on the group commit's
 *  parent tree stops, unless the merge changed nothing and the member was empty by origin. */
const meldEmptiesGroup = async (
  ctx: Context,
  outcome: { readonly mergedTree: ObjectId; readonly oursTree: ObjectId },
  cData: CommitData,
  headData: CommitData,
): Promise<boolean> => {
  const parentId = headData.parents[0];
  const parentTree =
    parentId === undefined ? emptyTreeOid(ctx.hashConfig) : await treeOf(ctx, parentId);
  if (outcome.mergedTree !== parentTree) return false;
  // Stryker disable next-line ConditionalExpression: equivalent — an originally empty member changes nothing on its side, so its clean merge always yields oursTree; the first operand only skips the tree read, as git's is_index_unchanged does.
  return outcome.mergedTree !== outcome.oursTree || !(await isOriginallyEmpty(ctx, cData));
};

const meldGroupMember = async (
  ctx: Context,
  inst: PlannedInstruction,
  cData: CommitData,
  head: ObjectId,
  group: MeldGroup,
  isLast: boolean,
  policy: PickPolicy,
): Promise<MeldOutcome> => {
  const headData = await readCommitData(ctx, head);
  const outcome = await mergeUnderLock(ctx, inst.oid, cData, head, policy.fresh?.known);
  if (outcome.kind !== 'clean') return outcome;
  if (policy.onEmpty === 'drop' && (await becameEmpty(ctx, outcome, cData, policy.onEmpty))) {
    return { kind: 'dropped' };
  }
  if (await meldEmptiesGroup(ctx, outcome, cData, headData)) return { kind: 'empty' };
  const melds = withMeldMember(group, inst, cData);
  const melded = await hookRefusal(() => meldMessage(ctx, melds, isLast));
  if (melded.kind === 'refused') return { kind: 'hook-refused', error: melded.error };
  const message = melded.value;
  const created = await amendGroupCommit(ctx, headData, head, outcome.mergedTree, {
    action: inst.action,
    message,
  });
  return {
    kind: 'committed',
    created,
    message,
    group: { ...melds, pending: [...melds.pending, inst.oid] },
  };
};

/** The group commit's replacement on HEAD's parent, then `post-commit`. */
const amendGroupCommit = async (
  ctx: Context,
  headData: CommitData,
  head: ObjectId,
  tree: ObjectId,
  meld: { readonly action: PlannedInstruction['action']; readonly message: string },
): Promise<ObjectId> => {
  const created = await commitAndAdvance(ctx, {
    tree,
    parent: headData.parents[0],
    expected: head,
    author: headData.author,
    message: meld.message,
    reflog: rebaseActionReflog(meld.action, subjectLine(meld.message)),
    carried: amendedExtraHeaders(headData.extraHeaders),
  });
  await runInformationalHook(ctx, 'post-commit');
  return created;
};

/** The meld's message through `prepare-commit-msg`: a last squash goes through git's editor commit —
 *  COMMIT_EDITMSG always written, the squash's own message as the editor's text, `strip` when
 *  `commit.cleanup` is unset, an empty result refused — every other meld through the sequencer's own
 *  cleanup. The group is left as it was on a refusal. */
const meldMessage = async (ctx: Context, group: MeldGroup, isLast: boolean): Promise<string> => {
  const input = meldHookInput(group, isLast);
  if (!isLast) return templateMessage(ctx, input);
  if (fixupOnlyGroup(group)) return pickMessage(ctx, input);
  return cleanEditorMessage(ctx, await applyEditorMessageHook(ctx, input, group.inline));
};

const fixupOnlyGroup = (group: MeldGroup): boolean =>
  group.fixups.every((member) => member.action === 'fixup');

/** The group with `inst` noted in it: git writes a member into `message-squash` and `current-fixups`
 *  before it picks it, so a member the drop policy then drops still shows in the group's message. */
const withMeldMember = (
  group: MeldGroup,
  inst: PlannedInstruction,
  cData: CommitData,
): MeldGroup => ({
  ...group,
  members: [...group.members, { message: cData.message, skip: inst.action === 'fixup' }],
  fixups: [...group.fixups, { action: inst.action as 'squash' | 'fixup', oid: inst.oid }],
  inline: inst.action === 'squash' && inst.message !== undefined ? inst.message : group.inline,
});

/** What `prepare-commit-msg` gets for the member: the template, or — on a fixup-only group's last
 *  member — the base's message. */
const meldHookInput = (group: MeldGroup, isLast: boolean): string =>
  isLast && fixupOnlyGroup(group)
    ? group.baseMessage
    : buildCombinedMessage([{ message: group.baseMessage }, ...group.members]);

/** Replay `ic.todo` from `startHead`. Stops on the first conflict or `edit`;
 *  otherwise finishes (updates the branch + reattaches HEAD). A run of
 *  squash/fixup melds into the preceding commit, threading `group`. */
const replayInteractive = async (
  ctx: Context,
  ic: InteractiveContext,
  startHead: ObjectId,
  seed: ReplaySeed,
): Promise<RebaseResult> => {
  let replay: InteractiveReplay = {
    head: startHead,
    applied: [...seed.applied],
    rewritten: [...seed.rewritten],
    group: seed.group ?? (await meldGroupFrom(ctx, startHead)),
  };
  await beginReplay(ctx, ic.todo);
  for (let i = 0; i < ic.todo.length; i += 1) {
    const outcome = await replayInstruction(ctx, ic, i, replay);
    if ('stop' in outcome) return outcome.stop;
    replay = outcome.next;
  }
  await finishRebase(ctx, { ...ic, reflogAction: REBASE_REFLOG_ACTION }, replay.head);
  await firePostRewrite(ctx, replay.rewritten);
  await endRebaseState(ctx);
  return { kind: 'rebased', commits: replay.applied };
};

/** Where an interactive replay stands: HEAD, what it applied and rewrote, the open meld group. */
interface InteractiveReplay {
  readonly head: ObjectId;
  readonly applied: ReadonlyArray<RebasedCommit>;
  readonly rewritten: ReadonlyArray<readonly [ObjectId, ObjectId]>;
  readonly group: MeldGroup;
}

/** A replayed todo line either stops the rebase or hands on where the replay stands next. */
type InteractiveLineOutcome =
  { readonly stop: RebaseResult } | { readonly next: InteractiveReplay };

/** One todo line under replay, with the commit it names. */
interface ReplayedLine {
  readonly ic: InteractiveContext;
  readonly index: number;
  readonly inst: PlannedInstruction;
  readonly cData: CommitData;
}

/** A meld group opened on `base`, its message the group's `# 1st commit message`. */
const meldGroupFrom = async (ctx: Context, base: ObjectId): Promise<MeldGroup> => ({
  baseMessage: (await readCommitData(ctx, base)).message,
  members: [],
  fixups: [],
  pending: [base],
  inline: undefined,
});

/** git finds nothing to do in a todo of drops, and never reaches the lines that unlink AUTO_MERGE. */
const isDropsOnly = (todo: InteractiveContext['todo']): boolean =>
  todo.every((inst) => inst.action === 'drop');

/** Replay todo line `index`: the stop's result when it stops, else the replay's next state. */
const replayInstruction = async (
  ctx: Context,
  ic: InteractiveContext,
  index: number,
  replay: InteractiveReplay,
): Promise<InteractiveLineOutcome> => {
  const inst = ic.todo[index]!;
  if (!isDropsOnly(ic.todo)) await removeAutoMerge(ctx);
  if (inst.action === 'drop') return { next: replay };
  const cData = await readCommitData(ctx, inst.oid);
  const line: ReplayedLine = { ic, index, inst, cData };
  if (inst.action === 'squash' || inst.action === 'fixup') return replayMeld(ctx, line, replay);
  return replayStep(ctx, line, replay);
};

const remainingAfter = (line: ReplayedLine): number => line.ic.todo.length - (line.index + 1);

/** The replay once `created` is recorded as the rewrite of `source`, HEAD advanced to it. */
const recordCreated = (
  replay: InteractiveReplay,
  source: ObjectId,
  created: ObjectId,
): InteractiveReplay => ({
  ...replay,
  head: created,
  applied: [...replay.applied, { source, created }],
  rewritten: [...replay.rewritten, [source, created]],
});

/** A squash/fixup line: meld it into the open group, or stop on its conflict. */
const replayMeld = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<InteractiveLineOutcome> => {
  const { ic, index, inst, cData } = line;
  const isLast = !meldContinues(ic.todo, index);
  const meld = await meldGroupMember(ctx, inst, cData, replay.head, replay.group, isLast, ic);
  await touchAbortSafety(ctx, 'created' in meld ? meld.created : replay.head);
  if (meld.kind === 'refused') return refuseMeldMember(ctx, line, replay, meld);
  if (meld.kind === 'empty') return { stop: await stopOnEmptyMeld(ctx, line, replay) };
  if (meld.kind === 'dropped') return dropMeldMember(ctx, line, replay, isLast);
  if (meld.kind === 'hook-refused') {
    await persistMeldStop(ctx, line, replay);
    throw meld.error;
  }
  if (meld.kind === 'conflict') {
    await persistMeldStop(ctx, line, replay);
    return { stop: conflictResult(inst.oid, meld.conflicts, remainingAfter(line)) };
  }
  await fireAmendRewrite(ctx, replay.head, meld.created);
  const recorded = { ...recordCreated(replay, inst.oid, meld.created), group: meld.group };
  if (meldContinues(ic.todo, index)) return { next: recorded };
  await closeSquashGroup(ctx, line, meld.group);
  return { next: flushMeldGroup(recorded) };
};

/** A meld's stop (conflict, refused by a hook, or empty); git also drafts `SQUASH_MSG` when the
 *  group's last line stops while the group holds a `squash`. */
const persistMeldStop = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<void> => {
  const files = meldGroupFiles(line, replay);
  const squashed =
    !meldContinues(line.ic.todo, line.index) &&
    files.currentFixups.some((member) => member.action === 'squash');
  await persistInteractiveStop(ctx, line.ic, line.index, {
    ...meldStopFields(line, replay, files),
    ...(squashed ? { squashMsg: files.messageSquash } : {}),
  });
};

/** git commits a group holding a `squash` through its message editor, by a `git commit` that drops
 *  AUTO_MERGE, and writes REBASE_HEAD for it; the next todo line unlinks that one, so only a group
 *  closing the todo leaves it behind. */
const closeSquashGroup = async (
  ctx: Context,
  line: ReplayedLine,
  group: MeldGroup,
): Promise<void> => {
  if (!group.fixups.some((member) => member.action === 'squash')) return;
  await removeAutoMerge(ctx);
  if (remainingAfter(line) > 0) return;
  await writeRebaseHead(ctx, line.inst.oid);
};

/** git's `--empty=drop` drops a member the replay made empty: the group keeps its commit, the member
 *  answers to nothing in `rewritten-list`, and only a later member's commit carries its message. */
const dropMeldMember = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  isLast: boolean,
): Promise<InteractiveLineOutcome> => {
  await removeAutoMerge(ctx);
  if (isLast) return { next: flushMeldGroup(replay) };
  return { next: { ...replay, group: withMeldMember(replay.group, line.inst, line.cData) } };
};

/** git flushes `rewritten-pending` when its group ends: every member answers to the group's final commit. */
const flushMeldGroup = (replay: InteractiveReplay): InteractiveReplay => {
  const held = heldGroupRewrites(replay);
  return {
    ...replay,
    rewritten: [...held.rewritten, ...held.pending.map((source) => [source, replay.head] as const)],
  };
};

/** The fields every interactive stop records: the stopped commit, its author and data, a message. */
const stoppedLineFields = (line: ReplayedLine, message: string) => ({
  stoppedSha: line.inst.oid,
  author: line.cData.author,
  message,
  cData: line.cData,
});

/** git holds a group's rewrites in `rewritten-pending`, under the original oids, until the group ends:
 *  the base answers to the commit it was picked from, and none of them sits in `rewritten-list`. */
const heldGroupRewrites = (replay: InteractiveReplay) => {
  const [base, ...members] = replay.group.pending;
  const baseSource = replay.rewritten.find(([, created]) => created === base)?.[0] ?? base;
  const pending = [baseSource as ObjectId, ...members];
  return {
    pending,
    rewritten: replay.rewritten.filter(([source]) => !pending.includes(source)),
  };
};

/** The group files a meld leaves: the template so far, with the member. */
const meldGroupFiles = (line: ReplayedLine, replay: InteractiveReplay) => {
  const { inst, cData } = line;
  const { group } = replay;
  const messageSquash = buildCombinedMessage([
    { message: group.baseMessage },
    ...group.members,
    { message: cData.message, skip: inst.action === 'fixup' },
  ]);
  const currentFixups = [
    ...group.fixups,
    { action: inst.action as 'squash' | 'fixup', oid: inst.oid },
  ];
  return {
    currentFixups,
    rewrittenPending: heldGroupRewrites(replay).pending,
    messageSquash,
    ...fixupOnlyMessage(currentFixups, group.baseMessage),
  };
};

/** The stop a conflicted meld persists. */
const meldStopFields = (
  line: ReplayedLine,
  replay: InteractiveReplay,
  files: ReturnType<typeof meldGroupFiles>,
): StopFields => {
  return {
    ...stoppedLineFields(line, files.messageSquash),
    rewritten: heldGroupRewrites(replay).rewritten,
    amend: replay.head,
    ...files,
    mergeMsg: files.messageSquash,
  };
};

/** The member's clean merge left the group commit's parent tree: persist the meld stop first, as git's
 *  amend dies over an already-written stop when a status-class key is malformed. */
const stopOnEmptyMeld = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<RebaseResult> => {
  await persistMeldStop(ctx, line, replay);
  await assertDiffConfigValid(ctx, 'status');
  return { kind: 'empty', commit: line.inst.oid, remaining: remainingAfter(line) };
};

/** A refused squash/fixup member: reschedule it with the group's files, not `rewritten-list`. */
const refuseMeldMember = (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  refusal: WorktreeRefusal,
): Promise<never> => {
  const held = { ...replay, rewritten: heldGroupRewrites(replay).rewritten };
  return refuseInteractiveLine(ctx, line, held, refusal, meldGroupFiles(line, replay));
};

/** An interactive loop's refused line: reschedule it with the rewrites made so far,
 *  and the open meld group's files when the line is a squash/fixup member. */
const refuseInteractiveLine = (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  refusal: WorktreeRefusal,
  meld?: MeldMarkers,
): Promise<never> => {
  const { ic, index } = line;
  const refused: RefusedLine = {
    done: [...ic.doneBefore, ...ic.todo.slice(0, index + 1)],
    remaining: ic.todo.slice(index),
    commit: line.inst.oid,
    author: line.cData.author,
    rewritten: replay.rewritten,
    ...(meld === undefined ? {} : { meld }),
  };
  return refuseRescheduled(ctx, ic, refused, refusal);
};

/** Any other line: step it, stopping on a conflict or an `edit`; a commit it
 *  produces opens a new meld group. */
const replayStep = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<InteractiveLineOutcome> => {
  const { inst, cData } = line;
  const step = await stepInstruction(ctx, inst, cData, replay.head, line.ic);
  await touchAbortSafety(ctx, 'created' in step ? step.created : replay.head);
  if (step.kind === 'refused') return refuseInteractiveLine(ctx, line, replay, step);
  if (step.kind === 'conflict') {
    return { stop: await stopOnStepConflict(ctx, line, replay, step.conflicts) };
  }
  if (step.kind === 'empty') return emptyPick(ctx, line, replay);
  if (step.kind === 'hook-refused') return stopOnHookRefusal(ctx, line, replay, step);
  if (step.kind === 'pick-refused') return stopOnPickRefusal(ctx, line, replay, step.error);
  if (step.kind === 'edit-stop')
    return { stop: await stopForEdit(ctx, line, replay, step.created) };
  const recorded = recordCreated(replay, inst.oid, step.created);
  return { next: { ...recorded, group: await meldGroupFrom(ctx, step.created) } };
};

const stopOnStepConflict = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  conflicts: ReadonlyArray<MergeConflict>,
): Promise<RebaseResult> => {
  const message = conflictMergeMsg(
    line.cData.message,
    sortedRecordedPaths(conflicts),
    await configuredCleanup(ctx),
  );
  await persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, message),
    rewritten: replay.rewritten,
    mergeMsg: message,
  });
  return conflictResult(line.inst.oid, conflicts, remainingAfter(line));
};

/** git's `--empty=drop` drops the pick with its AUTO_MERGE and records no rewrite, still stopping for
 *  an `edit` line; the other policy stops. */
const emptyPick = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<InteractiveLineOutcome> => {
  if (line.ic.onEmpty === 'stop') return { stop: await stopOnEmptyPick(ctx, line, replay) };
  await removeAutoMerge(ctx);
  if (line.inst.action === 'edit') return { stop: await stopForDroppedEdit(ctx, line, replay) };
  return { next: replay };
};

/** git stops at a dropped `edit` line with nothing to amend: HEAD stays at the previous commit. */
const stopForDroppedEdit = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<RebaseResult> => {
  await persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, line.cData.message),
    rewritten: replay.rewritten,
  });
  return { kind: 'stopped', commit: line.inst.oid, remaining: remainingAfter(line) };
};

/** git leaves the picked commit as HEAD with the stop recorded, then dies over the hook's refusal:
 *  one it fast-forwarded to is to be amended, one it made is not. */
const stopOnHookRefusal = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  { created, error }: HookRefused,
): Promise<never> => {
  await persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, line.cData.message),
    rewritten: replay.rewritten,
    ...(created === line.inst.oid ? { amend: created } : {}),
  });
  throw error;
};

/** git's `sequencer_commit` stops on the pick, even for `edit`: CHERRY_PICK_HEAD, the original message,
 *  nothing to amend. */
const stopOnPickRefusal = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  error: TsgitError,
): Promise<never> => {
  await persistPickStop(ctx, line, replay);
  throw error;
};

const persistPickStop = (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<void> =>
  persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, line.cData.message),
    rewritten: replay.rewritten,
    mergeMsg: line.cData.message,
    cherryPickHead: line.inst.oid,
  });

/** The clean replay left HEAD's tree: persist the stop first, as git's commit child
 *  dies over an already-written stop when a status-class key is malformed. */
const stopOnEmptyPick = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
): Promise<RebaseResult> => {
  await persistPickStop(ctx, line, replay);
  await assertDiffConfigValid(ctx, 'status');
  return { kind: 'empty', commit: line.inst.oid, remaining: remainingAfter(line) };
};

const stopForEdit = async (
  ctx: Context,
  line: ReplayedLine,
  replay: InteractiveReplay,
  created: ObjectId,
): Promise<RebaseResult> => {
  await persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, line.cData.message),
    rewritten: replay.rewritten,
    amend: created,
  });
  return { kind: 'stopped', commit: line.inst.oid, remaining: remainingAfter(line) };
};

/** git builds the default todo before it touches anything: a missing upstream-side object refuses the start. */
const defaultTodoOf = async (
  ctx: Context,
  plan: InteractivePlan,
): Promise<ReadonlyArray<PlannedLine>> =>
  buildTodoEntries(
    ctx,
    await resolveRebaseReplay(ctx, {
      upstream: plan.upstream,
      head: plan.headCommit,
      hidesGitlink: plan.submoduleIgnores.hidesGitlink,
    }),
  );

const interactiveContextOf = (
  plan: InteractivePlan,
  todo: ReadonlyArray<PlannedInstruction>,
  foldCount: number,
  fresh: FreshStop,
): InteractiveContext => ({
  branch: plan.branch,
  onto: plan.onto,
  origHead: plan.headCommit,
  doneBefore: todo.slice(0, foldCount),
  todo: todo.slice(foldCount),
  fresh,
  redundantCommits: 'stop',
  onEmpty: 'stop',
  submoduleIgnores: plan.submoduleIgnores,
});

/** git dies on a faulty todo after it started the rebase: HEAD detached at onto, the state files written. */
const refuseNotStarted = async (
  ctx: Context,
  plan: InteractivePlan,
  faults: ReadonlyArray<RebaseTodoFault>,
): Promise<never> => {
  await detachInteractive(ctx, plan.headCommit, plan.ontoName, plan.onto);
  throw rebaseTodoInvalid(faults);
};

const rebaseRunInteractive = async (ctx: Context, plan: InteractivePlan): Promise<RebaseResult> => {
  assertInstructionsWellFormed(plan.instructions);
  const defaultTodo = await defaultTodoOf(ctx, plan);
  const header = await backupHeaderOf(ctx, plan.upstream, plan.headCommit, plan.onto);
  const fresh = await freshStopOf(ctx, header, defaultTodo);
  const start = { branch: plan.branch, onto: plan.onto, origHead: plan.headCommit };
  const written = plan.instructions.map(({ action, oid }) => ({ action, oid }));
  // git holds the todo as written until its parser has read every line, so a line that dies it leaves this state.
  await recordStart(ctx, start, fresh, { done: [], todo: written });
  const parse = await parseTodoInstructions(ctx, plan.instructions);
  if (parse.kind === 'faulty') return refuseNotStarted(ctx, plan, parse.faults);
  const todo = parse.planned;
  const foldCount = await leadingFold(ctx, todo, plan.onto);
  const foldedHead = foldCount > 0 ? todo[foldCount - 1]!.oid : plan.onto;
  const started = interactiveContextOf(plan, todo, foldCount, fresh);
  await recordStart(ctx, start, fresh, { done: started.doneBefore, todo: started.todo });
  await detachInteractive(ctx, plan.headCommit, plan.ontoName, foldedHead);
  const seed: ReplaySeed = {
    applied: started.doneBefore.map((t) => ({ source: t.oid, created: t.oid })),
    rewritten: [],
  };
  return replayInteractive(ctx, started, foldedHead, seed);
};

/** The stopped line's commit: a rebase stops only on a commit-carrying line. */
const stoppedCommit = (state: Pick<RebaseState, 'done'>): ObjectId =>
  (state.done[state.done.length - 1] as { readonly oid: ObjectId }).oid;

/** An interactive todo's lines: tsgit's interactive instructions carry commit verbs only. */
const commitEntries = (lines: RebaseState['done']): ReadonlyArray<PlannedInstruction> =>
  lines.filter((line): line is PlannedInstruction => COMMIT_ACTIONS.has(line.action));

const COMMIT_ACTIONS: ReadonlySet<string> = new Set([
  'pick',
  'reword',
  'edit',
  'squash',
  'fixup',
  'drop',
]);

/** A rebase is interactive when any instruction carries a non-`pick` verb — a
 *  pure-pick stop resumes through the (identical) non-interactive path. An
 *  `amend` stop always carries a non-`pick` verb (`edit`/`squash`/`fixup`) in
 *  its todo, so the verb check subsumes an explicit `amend` test. */
const isInteractiveState = (state: Pick<RebaseState, 'done' | 'remaining'>): boolean =>
  [...state.done, ...state.remaining].some((e) => INTERACTIVE_VERBS.has(e.action));

const INTERACTIVE_VERBS: ReadonlySet<string> = new Set([
  'reword',
  'edit',
  'squash',
  'fixup',
  'drop',
]);

/** Resume an interactive stop: commit the resolution (conflict) or amend/keep
 *  the edit'd commit, then replay the remaining todo. */
const rebaseContinueInteractive = async (
  ctx: Context,
  state: RebaseState,
): Promise<RebaseResult> => {
  const ic: InteractiveContext = {
    branch: branchOf(state.headName),
    onto: state.onto,
    origHead: state.origHead,
    doneBefore: commitEntries(state.done),
    todo: commitEntries(state.remaining),
    onEmpty: await readRedundantCommitPolicy(ctx),
    submoduleIgnores: submoduleIgnoreModes(ctx),
  };
  const tree = await writeContinuedIndex(ctx);
  const currentHead = await resolveRef(ctx, HEAD);
  const resumeHead = await resumeInteractiveStop(ctx, state, tree, currentHead);
  // git's `commit_staged_changes` drops AUTO_MERGE once it commits the stop.
  if (resumeHead !== currentHead) await concludeStopCommit(ctx);
  else await concludeCleanStop(ctx, []);
  return replayInteractive(ctx, ic, resumeHead, await resumedSeed(ctx, ic, state, resumeHead));
};

/** What a resume reads of a stop to tell the commits it holds. */
type StoppedMembers = Pick<RebaseState, 'done' | 'currentFixups'>;

/** The stopped commit and the group members `rewritten-pending` holds, each once. */
const heldSources = async (
  ctx: Context,
  state: StoppedMembers,
): Promise<ReadonlyArray<ObjectId>> => [
  ...new Set([...((await readRewrittenPending(ctx)) ?? []), stoppedCommit(state)]),
];

/** What a resumed stop hands the replay: its held commits land on `head`, unless the next line
 *  continues their meld group, which then holds them until it ends — as git's `record_in_rewritten`. */
const resumedSeed = async (
  ctx: Context,
  ic: InteractiveContext,
  state: StoppedMembers,
  head: ObjectId,
): Promise<ReplaySeed> => {
  const held = await heldSources(ctx, state);
  const listed = await readRewrittenList(ctx);
  const [next] = ic.todo;
  if (next?.action !== 'squash' && next?.action !== 'fixup') {
    return {
      applied: [],
      rewritten: [...listed, ...held.map((source) => [source, head] as const)],
    };
  }
  const group: MeldGroup = {
    ...(await meldGroupFrom(ctx, head)),
    pending: [...held],
    fixups: [...(state.currentFixups ?? [])],
  };
  return { applied: [], rewritten: listed, group };
};

/** The commit that concludes a stop takes its `AUTO_MERGE`, `MERGE_MSG` and `CHERRY_PICK_HEAD` with it. */
const concludeStopCommit = async (ctx: Context): Promise<void> => {
  await removeAutoMerge(ctx);
  await clearMergeMsg(ctx);
  await clearSquashMsg(ctx);
  await clearCherryPickHead(ctx);
};

/** git's `commit_staged_changes`: nothing staged against HEAD → keep HEAD (the
 *  caller committed, or left the edit as is); an edit stop amends only while
 *  HEAD is still the edit'd commit; a conflict stop commits the resolution. */
const resumeInteractiveStop = async (
  ctx: Context,
  state: RebaseState,
  tree: ObjectId,
  currentHead: ObjectId,
): Promise<ObjectId> => {
  const clean = await treeMatchesCommit(ctx, tree, currentHead);
  if (state.currentFixups !== undefined && !clean) {
    return commitFixupResolution(ctx, state, tree, currentHead);
  }
  if (state.currentFixups !== undefined) await dropFixupGroup(ctx);
  if (clean) return currentHead;
  if (state.amend === undefined) {
    return commitStoppedResolution(ctx, state, tree, { head: currentHead, mergeParents: [] });
  }
  if (state.amend !== currentHead) throw await uncommittedOnTopOfEdit(ctx, currentHead);
  return amendEditStop(ctx, state, tree, currentHead);
};

/** An edit stop still at the edit'd commit: the staged changes amend it in place. */
const amendEditStop = async (
  ctx: Context,
  state: RebaseState,
  tree: ObjectId,
  editedHead: ObjectId,
): Promise<ObjectId> => {
  await assertDiffConfigValid(ctx, 'status');
  const amendCommit = await readCommitData(ctx, editedHead);
  const message = await commitResolutionMessage(ctx, stripspace(state.message));
  const created = await commitAndAdvance(ctx, {
    tree,
    parent: amendCommit.parents[0],
    expected: editedHead,
    author: state.author,
    message,
    reflog: rebaseContinueReflog(subjectLine(message)),
    carried: amendedExtraHeaders(amendCommit.extraHeaders),
  });
  await runInformationalHook(ctx, 'post-commit');
  await fireAmendRewrite(ctx, editedHead, created);
  return created;
};

/** Changes staged on top of a commit the caller made at an edit stop: git
 *  refuses to fold them into either commit. */
const uncommittedOnTopOfEdit = async (ctx: Context, head: ObjectId): Promise<TsgitError> => {
  const headTree = (await readCommitData(ctx, head)).tree;
  return workingTreeDirty({ localChanges: await stagedChangePaths(ctx, headTree), untracked: [] });
};

/** A squash/fixup meld conflicted: commit the resolution as the group commit
 *  (replacing the base — its parent), with the combined message cleaned by `commit.cleanup`. */
const commitFixupResolution = async (
  ctx: Context,
  state: RebaseState,
  tree: ObjectId,
  currentHead: ObjectId,
): Promise<ObjectId> => {
  await assertDiffConfigValid(ctx, 'status');
  return commitGroup(ctx, {
    tree,
    head: currentHead,
    text: state.message,
    hookSource: 'message',
    cleaning: await configuredEditorCleaning(ctx),
  });
};

/** Commit `tree` as the group commit replacing `head`: its hooked, cleaned `text`, its
 *  author, its parent; then `post-commit` and the `amend` rewrite. */
const commitGroup = async (
  ctx: Context,
  group: {
    readonly tree: ObjectId;
    readonly head: ObjectId;
    readonly text: string;
    readonly hookSource: PrepareCommitMsgSource;
    readonly cleaning: EditorCleaning;
  },
): Promise<ObjectId> => {
  const baseData = await readCommitData(ctx, group.head);
  const message = await commitResolutionMessage(ctx, group.text, group.hookSource, group.cleaning);
  const created = await commitAndAdvance(ctx, {
    tree: group.tree,
    parent: baseData.parents[0],
    expected: group.head,
    author: baseData.author,
    message,
    reflog: rebaseContinueReflog(subjectLine(message)),
    carried: amendedExtraHeaders(baseData.extraHeaders),
  });
  await runInformationalHook(ctx, 'post-commit');
  await fireAmendRewrite(ctx, group.head, created);
  return created;
};

/** A squash/fixup conflict stop also carries `amend` (the group commit), but
 *  only an `edit` stop committed the stopped commit itself. */
const isEditStop = (state: RebaseState): state is RebaseState & { readonly amend: ObjectId } =>
  state.amend !== undefined && state.currentFixups === undefined;

/** git's skip is `reset --hard HEAD` then continue: an edit stop's commit is
 *  already made, so it stays and the remaining todo replays on top of it; a
 *  conflict stop never committed, so HEAD already sits at the last good pick. */
const rebaseSkipInteractive = async (ctx: Context, state: RebaseState): Promise<RebaseResult> => {
  const target = await resetSkippedStop(ctx);
  if (isEditStop(state)) return rebaseContinueInteractive(ctx, state);
  const ic: InteractiveContext = {
    branch: branchOf(state.headName),
    onto: state.onto,
    origHead: state.origHead,
    doneBefore: commitEntries(state.done),
    todo: commitEntries(state.remaining),
    onEmpty: await readRedundantCommitPolicy(ctx),
    submoduleIgnores: submoduleIgnoreModes(ctx),
  };
  const resume = isMelding(state)
    ? await skipMeldMember(ctx, ic, state, target)
    : { head: target, seed: await resumedSeed(ctx, ic, state, target) };
  return replayInteractive(ctx, ic, resume.head, resume.seed);
};

interface SkipResume {
  readonly head: ObjectId;
  readonly seed: ReplaySeed;
}

type MeldingState = RebaseState & { readonly currentFixups: ReadonlyArray<CurrentFixup> };

const isMelding = (state: RebaseState): state is MeldingState => state.currentFixups !== undefined;

/** A skipped squash/fixup member leaves its group: it is the last `current-fixups` entry. */
const skipMeldMember = async (
  ctx: Context,
  ic: InteractiveContext,
  state: MeldingState,
  head: ObjectId,
): Promise<SkipResume> => {
  const remaining = state.currentFixups.slice(0, -1);
  const kept = { ...state, currentFixups: remaining };
  const [next] = ic.todo;
  if (state.amend !== head || remaining.length === 0) {
    return { head, seed: await resumedSeed(ctx, ic, kept, head) };
  }
  if (next?.action !== 'squash' && next?.action !== 'fixup') {
    return recommitGroup(ctx, state, head, remaining);
  }
  const group = await reopenedWithout(ctx, state, remaining);
  if (group === undefined) return { head, seed: await resumedSeed(ctx, ic, kept, head) };
  return { head, seed: { applied: [], rewritten: await readRewrittenList(ctx), group } };
};

/** A skipped member ended its group: git has dropped its line from `current-fixups`, then commits
 *  HEAD's own message back through the commit hooks, and the group's sources land on that commit.
 *  With a `squash` left git opens its editor on the message; with only fixups it always strips it. */
const recommitGroup = async (
  ctx: Context,
  state: RebaseState,
  head: ObjectId,
  remaining: ReadonlyArray<CurrentFixup>,
): Promise<SkipResume> => {
  await writeCurrentFixups(ctx, remaining);
  const headData = await readCommitData(ctx, head);
  const squashed = remaining.some((member) => member.action === 'squash');
  const created = await commitGroup(ctx, {
    tree: headData.tree,
    head,
    text: headData.message,
    hookSource: 'commit',
    cleaning: squashed ? await configuredEditorCleaning(ctx) : STRIPPED,
  });
  await dropFixupGroup(ctx);
  const held = await heldSources(ctx, state);
  const rewritten = [
    ...(await readRewrittenList(ctx)),
    ...held.map((source) => [source, created] as const),
  ];
  return { head: created, seed: { applied: [], rewritten } };
};

/** The group still open after its skipped member left, holding the skipped commit as folded. */
const reopenedWithout = async (
  ctx: Context,
  state: RebaseState,
  remaining: ReadonlyArray<CurrentFixup>,
): Promise<MeldGroup | undefined> => {
  const squash = await readMessageSquash(ctx);
  if (squash === undefined) return undefined;
  const pending = await heldSources(ctx, state);
  return meldGroupOf(ctx, { fixups: remaining, pending, squash });
};
