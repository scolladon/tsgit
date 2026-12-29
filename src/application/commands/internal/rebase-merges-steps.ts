/**
 * The `--rebase-merges` todo verbs as git's sequencer runs them: `label` names
 * HEAD `refs/rewritten/<label>` (deleted when the rebase ends), `reset` moves
 * HEAD and the work tree to a label, and `merge -C` recreates a merge — a
 * fast-forward when nothing under it changed, else a merge of HEAD with the
 * label committed with the original's message and author.
 */

import type { FlatTreeEntry } from '../../../domain/diff/flat-tree.js';
import { TsgitError } from '../../../domain/error.js';
import { errorDataCode } from '../../../domain/error-data-code.js';
import type { GitIndex } from '../../../domain/git-index/index.js';
import {
  type MergeConflict,
  type MergeLabels,
  mergeLabelsWithBase,
} from '../../../domain/merge/index.js';
import type { OrtStrategyOptions } from '../../../domain/merge/strategy-options.js';
import type { CommitData } from '../../../domain/objects/commit.js';
import { subjectLine } from '../../../domain/objects/commit-message.js';
import { type FilePath, type ObjectId, RefName, zeroOid } from '../../../domain/objects/index.js';
import type { RebaseTodoLine } from '../../../domain/rebase/index.js';
import {
  REBASE_REFLOG_ACTION,
  rebaseFastForwardReflog,
  rebaseMergeReflog,
  rebaseOctopusMergeReflog,
  rebaseResetReflog,
} from '../../../domain/reflog/reflog-messages.js';
import type { Context } from '../../../ports/context.js';
import {
  type ApplyMergeInput,
  type ApplyMergeResult,
  applyMergeToWorktree,
} from '../../primitives/apply-merge-to-worktree.js';
import { buildIndexFromTree } from '../../primitives/build-index-from-tree.js';
import { readConfig } from '../../primitives/config-read.js';
import { createCommit } from '../../primitives/create-commit.js';
import { flattenEscapedTree } from '../../primitives/flatten-tree.js';
import { removeAutoMerge, writeAutoMerge } from '../../primitives/internal/auto-merge-ref.js';
import { acquireIndexLock, type IndexLock } from '../../primitives/internal/index-lock.js';
import { readSequencerMergeConfig } from '../../primitives/internal/merge-rename-config.js';
import { mergeBasesOf } from '../../primitives/merge-base.js';
import { readIndex } from '../../primitives/read-index.js';
import { getRefStore } from '../../primitives/ref-store.js';
import { resolveRef } from '../../primitives/resolve-ref.js';
import { runBlockingHook, runInformationalHook } from '../../primitives/run-hook.js';
import { synthesizeTreeFromIndex } from '../../primitives/synthesize-tree-from-index.js';
import { type MergeBaseTree, resolveMergeBaseTree } from '../../primitives/virtual-merge-base.js';
import { conflictsHint } from './cherry-pick-state.js';
import { stagedChangePaths } from './clean-work-tree.js';
import {
  applyCommitMessageHooks,
  applyEditorMessageHook,
  configuredCleanup,
  hookRefusal,
  sequencerCleanup,
} from './commit-hooks.js';
import { resolveCommitIsh } from './commit-ish.js';
import { resolveCurrentIdentity } from './current-identity.js';
import { treeOf } from './history-rewrite.js';
import {
  clearMergeMsg,
  clearMergeStopFiles,
  writeMergeHead,
  writeMergeHeads,
  writeMergeMode,
  writeMergeMsg,
  writeOrigHead,
} from './merge-state.js';
import { type OctopusResult, octopusMerge } from './octopus-merge.js';
import { workTreeTakes, writeOctopusConflict, writeOctopusTree } from './octopus-worktree.js';
import {
  attemptProtectedResetWorktreeToCommit,
  type ResetOutcome,
  refusalOrRethrow,
  type WorktreeRefusal,
} from './reset-worktree.js';

const HEAD = 'HEAD' as RefName;
const REWRITTEN_PREFIX = 'refs/rewritten/';

const rewrittenRef = (label: string): RefName => RefName.from(`${REWRITTEN_PREFIX}${label}`);

/** git's `lookup_label`: `refs/rewritten/<label>`, else the label read as a commit-ish. */
const lookupLabel = async (
  ctx: Context,
  label: string,
): Promise<{ readonly id: ObjectId; readonly name: string }> => {
  const ref = rewrittenRef(label);
  const value = await getRefStore(ctx).resolveDirect(ref);
  if (value.kind === 'direct') return { id: value.id, name: ref };
  return { id: await resolveCommitIsh(ctx, label), name: label };
};

/** git's `do_label`. */
export const labelHead = async (ctx: Context, label: string): Promise<void> => {
  const head = await resolveRef(ctx, HEAD);
  const name = rewrittenRef(label);
  const refs = getRefStore(ctx);
  const previous = await refs.resolveDirect(name);
  const oldId = previous.kind === 'direct' ? previous.id : zeroOid(ctx.hashConfig);
  await refs.applyRefUpdates([
    {
      kind: 'set',
      name,
      id: head,
      reflog: { oldId, newId: head, message: `rebase (label) '${label}'` },
    },
  ]);
};

/** Move the detached HEAD to `target` with `message`, the index and work tree following. */
const moveHead = async (ctx: Context, target: ObjectId, message: string): Promise<ResetOutcome> => {
  const from = await resolveRef(ctx, HEAD);
  const outcome = await attemptProtectedResetWorktreeToCommit(ctx, target);
  if (outcome.kind === 'refused') return outcome;
  // git's ref transaction leaves an unchanged ref, and its reflog, alone.
  if (from !== target) {
    await getRefStore(ctx).applyRefUpdates([
      { kind: 'set', name: HEAD, id: target, reflog: { oldId: from, newId: target, message } },
    ]);
  }
  return outcome;
};

/** git's `do_reset`; a refusal leaves HEAD where it was. */
export const resetToLabel = async (
  ctx: Context,
  label: string,
  reflogAction: string,
): Promise<{ readonly kind: 'moved'; readonly head: ObjectId } | WorktreeRefusal> => {
  const { id } = await lookupLabel(ctx, label);
  const outcome = await moveHead(ctx, id, rebaseResetReflog(label, reflogAction));
  return outcome.kind === 'refused' ? outcome : { kind: 'moved', head: id };
};

export type FastForwardOutcome = { readonly kind: 'moved' } | WorktreeRefusal;

/** git's `fast_forward_to` from a rebase: HEAD moves to a kept commit, unless an occupant refuses. */
export const fastForwardHead = async (
  ctx: Context,
  target: ObjectId,
  reflogAction = REBASE_REFLOG_ACTION,
): Promise<FastForwardOutcome> => {
  const outcome = await moveHead(ctx, target, rebaseFastForwardReflog(reflogAction));
  return outcome.kind === 'refused' ? outcome : { kind: 'moved' };
};

/** Every `refs/rewritten/` label the executed lines created, deleted as the rebase ends. */
export const deleteRewrittenRefs = async (
  ctx: Context,
  lines: ReadonlyArray<RebaseTodoLine>,
): Promise<void> => {
  const refs = getRefStore(ctx);
  for (const line of lines) {
    if (line.action !== 'label') continue;
    const name = rewrittenRef(line.label);
    if ((await refs.resolveDirect(name)).kind !== 'missing') {
      await refs.applyRefUpdates([{ kind: 'delete', name }]);
    }
  }
};

export interface MergeTreesInput {
  readonly baseTree: ObjectId | undefined;
  readonly ours: ObjectId;
  readonly theirsTree: ObjectId;
  readonly labels: MergeLabels;
  /** `head-tree`: the merge sees `ours`' tree as its index, as git's two-head `merge -C` does, so a staged change is invisible to it. */
  readonly indexAs: 'on-disk' | 'head-tree';
}

export type MergeTreesOutcome =
  | { readonly kind: 'clean'; readonly mergedTree: ObjectId; readonly oursTree: ObjectId }
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | WorktreeRefusal;

/** A three-way merge into the index and work tree under the index lock; nothing is committed. */
export const mergeTreesUnderLock = async (
  ctx: Context,
  input: MergeTreesInput,
): Promise<MergeTreesOutcome> => {
  const oursTree = await treeOf(ctx, input.ours);
  const lock = await acquireIndexLock(ctx);
  try {
    return await mergeIntoLockedIndex(ctx, lock, input, oursTree);
  } finally {
    await lock.release();
  }
};

/** The on-disk index, or HEAD's tree as one, keeping the stat data of the entries that equal it. */
const mergeBaseIndex = async (
  ctx: Context,
  indexAs: MergeTreesInput['indexAs'],
  oursTree: ObjectId,
): Promise<GitIndex> => {
  const onDisk = await readIndex(ctx);
  if (indexAs !== 'head-tree') return onDisk;
  return {
    ...onDisk,
    entries: await buildIndexFromTree(ctx, { targetTree: oursTree, currentIndex: onDisk }),
  };
};

/** git's two-way merge refuses a path it writes where the index staged another version; the primitive raises that as a checkout refusal, a step reports it as the refusal it is. */
const applyOrRefuse = async (
  ctx: Context,
  input: ApplyMergeInput,
): Promise<ApplyMergeResult | WorktreeRefusal> => {
  try {
    return await applyMergeToWorktree(ctx, input);
  } catch (err) {
    return failedStrategy(err) ?? refusalOrRethrow(err);
  }
};

/** A driver that left no output fails git's internal merge: the pick is refused with that failure as its cause. */
const failedStrategy = (err: unknown): WorktreeRefusal | undefined =>
  errorDataCode(err) === 'MERGE_STRATEGY_FAILED'
    ? { kind: 'refused', localChanges: [], untracked: [], cause: err }
    : undefined;

/** Merge into the work tree and commit the result to the locked index. */
const mergeIntoLockedIndex = async (
  ctx: Context,
  lock: IndexLock,
  input: MergeTreesInput,
  oursTree: ObjectId,
): Promise<MergeTreesOutcome> => {
  const res = await applyOrRefuse(ctx, {
    baseTree: input.baseTree,
    oursTree,
    theirsTree: input.theirsTree,
    currentIndex: await mergeBaseIndex(ctx, input.indexAs, oursTree),
    labels: input.labels,
  });
  if (res.kind === 'refused') return res;
  if (res.kind === 'would-overwrite') {
    return { kind: 'refused', localChanges: res.localChanges, untracked: res.untracked };
  }
  if (res.kind === 'conflict') {
    await lock.commit(res.indexEntries, 'replace');
    return { kind: 'conflict', conflicts: res.conflicts };
  }
  await lock.commit(res.result.newIndexEntries, 'replace');
  // git commits the index, which keeps what it staged on paths the merge left alone.
  return { kind: 'clean', mergedTree: res.indexTree, oursTree };
};

export interface MergeStep {
  readonly source: ObjectId;
  readonly original: CommitData;
  readonly labels: ReadonlyArray<string>;
  readonly head: ObjectId;
  readonly reflogAction: string;
  /** A previous octopus's merge hooks may have staged a change a merge must refuse. */
  readonly stagedChangePossible?: boolean;
}

export type MergeStepOutcome =
  | {
      readonly kind: 'committed';
      readonly id: ObjectId;
      /** Set by a recreated octopus: a merge hook may have staged a change the next pick must refuse. */
      readonly stagedChangePossible?: true;
    }
  | { readonly kind: 'kept' }
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | { readonly kind: 'hook-refused'; readonly error: TsgitError }
  | WorktreeRefusal;

/** git's `can_fast_forward` for `merge -C`: HEAD and every merged label are the original's parents. */
const keepsOriginalParents = (step: MergeStep, merged: ReadonlyArray<ObjectId>): boolean => {
  const parents = [step.head, ...merged];
  const original = step.original.parents;
  return original.length === parents.length && original.every((p, i) => p === parents[i]);
};

/** git's `do_merge`: one merged label is a two-head merge, several an octopus. */
export const recreateMerge = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> =>
  step.labels.length > 1 ? recreateOctopus(ctx, step) : recreateTwoHead(ctx, step);

const recreateOctopus = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  const heads = await Promise.all(step.labels.map((label) => lookupLabel(ctx, label)));
  if (
    keepsOriginalParents(
      step,
      heads.map(({ id }) => id),
    )
  ) {
    return keepOriginal(ctx, step);
  }
  if ((await stagedRefusal(ctx, step)) !== undefined) return refuseOctopusOnStagedChange(ctx, step);
  return mergeOctopus(
    ctx,
    step,
    heads.map(({ id }) => id),
  );
};

/** git's `merge -s octopus`: HEAD and every label merged, committed with the original's message. */
const mergeOctopus = async (
  ctx: Context,
  step: MergeStep,
  ids: ReadonlyArray<ObjectId>,
): Promise<MergeStepOutcome> => {
  const headTree = await treeOf(ctx, step.head);
  const ours = (await flattenEscapedTree(ctx, headTree)).entries;
  const result = await attemptOctopus(ctx, step, ids, ours);
  if (result === undefined || result.kind === 'refused') return failBeforeLastHead(ctx, step);
  if (result.kind === 'conflict') return stopOnOctopusConflict(ctx, step, ids, { ours, result });
  return commitOctopus(ctx, step, ids, { tree: result.tree, headTree });
};

/** The octopus result, or `undefined` when a head before the last conflicted. A work tree that cannot take the result ends the same way. */
const attemptOctopus = async (
  ctx: Context,
  step: MergeStep,
  ids: ReadonlyArray<ObjectId>,
  ours: ReadonlyMap<FilePath, FlatTreeEntry>,
): Promise<OctopusResult | undefined> => {
  try {
    return await octopusMerge(
      ctx,
      step.head,
      ids.map((id) => ({ id, name: id })),
      (merged) => workTreeTakes(ctx, ours, merged),
    );
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'OCTOPUS_MERGE_FAILED') return undefined;
    throw err;
  }
};

/** git records `ORIG_HEAD` and leaves the message for the next attempt, the index and work tree untouched. */
const failBeforeLastHead = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  await writeMergeMsg(ctx, step.original.message);
  return failWithoutMessage(ctx, step);
};

/** The octopus ends as a stop with no conflicted path: git records `ORIG_HEAD`; callers write the rest. */
const failWithoutMessage = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  await writeOrigHead(ctx, step.head);
  return { kind: 'conflict', conflicts: [] };
};

/** git leaves `AUTO_MERGE` naming the index tree, and no `MERGE_MSG` a no-op merge before it wrote. */
const refuseOctopusOnStagedChange = async (
  ctx: Context,
  step: MergeStep,
): Promise<MergeStepOutcome> => {
  await writeAutoMerge(ctx, await synthesizeTreeFromIndex(ctx, (await readIndex(ctx)).entries));
  await clearMergeMsg(ctx);
  return failWithoutMessage(ctx, step);
};

const commitOctopus = async (
  ctx: Context,
  step: MergeStep,
  ids: ReadonlyArray<ObjectId>,
  trees: { readonly tree: ObjectId; readonly headTree: ObjectId },
): Promise<MergeStepOutcome> => {
  const refusal = await writeOctopusTree(ctx, { target: trees.tree, head: trees.headTree });
  if (refusal !== undefined) return refusal;
  await writeOctopusStop(ctx, step, ids, step.original.message);
  const hooked = await runMergeHooks(ctx, step.original.message);
  if ('error' in hooked) return refuseOctopus(ctx, step, hooked.error);
  const id = await commitMerge(
    ctx,
    step,
    trees.tree,
    ids,
    rebaseOctopusMergeReflog(ids),
    hooked.message,
  );
  await clearMergeStopFiles(ctx);
  await runInformationalHook(ctx, 'post-merge', { args: ['0'] });
  return { kind: 'committed', id, stagedChangePossible: true };
};

/** git's merge hooks in order; a refusal is returned so the stop can be written before it is thrown. */
const runMergeHooks = async (
  ctx: Context,
  original: string,
): Promise<{ readonly message: string } | { readonly error: TsgitError }> => {
  const ran = await hookRefusal(async () => {
    await runBlockingHook(ctx, 'pre-merge-commit');
    const message = await applyCommitMessageHooks(ctx, original, {
      file: 'MERGE_MSG',
      source: 'merge',
      noVerify: false,
      allowEmptyMessage: false,
    });
    return { message };
  });
  return ran.kind === 'done' ? ran.value : { error: ran.error };
};

/** A merge hook refused: the stop stays as written, `MERGE_MSG` back to the original whatever a hook wrote. */
const refuseOctopus = async (
  ctx: Context,
  step: MergeStep,
  error: TsgitError,
): Promise<MergeStepOutcome> => {
  await writeMergeMsg(ctx, `${step.original.message}\n`);
  return { kind: 'hook-refused', error };
};

/** The last head conflicted: the stop a `continue` resolves, `MERGE_MSG` carrying git's hint; a work
 *  tree that cannot take the conflict ends as a merge that failed before the last head. */
const stopOnOctopusConflict = async (
  ctx: Context,
  step: MergeStep,
  ids: ReadonlyArray<ObjectId>,
  stop: Parameters<typeof writeOctopusConflict>[1],
): Promise<MergeStepOutcome> => {
  const cleanup = await configuredCleanup(ctx);
  const refusal = await writeOctopusConflict(ctx, stop, (paths) =>
    writeOctopusStop(ctx, step, ids, `${step.original.message}\n${conflictsHint(paths, cleanup)}`),
  );
  return refusal === undefined
    ? { kind: 'conflict', conflicts: stop.result.conflicts }
    : failBeforeLastHead(ctx, step);
};

const writeOctopusStop = async (
  ctx: Context,
  step: MergeStep,
  ids: ReadonlyArray<ObjectId>,
  message: string,
): Promise<void> => {
  await writeMergeHeads(ctx, ids);
  await writeMergeMode(ctx, 'never');
  await writeMergeMsg(ctx, message);
  await writeOrigHead(ctx, step.head);
};

const keepOriginal = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  const moved = await fastForwardHead(ctx, step.source, step.reflogAction);
  return moved.kind === 'refused' ? moved : { kind: 'committed', id: step.source };
};

/** git writes the merge message before it finds the merge up to date, and leaves it behind. */
const keepUpToDate = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  await writeMergeMsg(ctx, step.original.message);
  return { kind: 'kept' };
};

const recreateTwoHead = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  const theirs = await lookupLabel(ctx, step.labels[0]!);
  if (keepsOriginalParents(step, [theirs.id])) return keepOriginal(ctx, step);
  const bases = await mergeBasesOf(ctx, [step.head, theirs.id], { all: true });
  const [first] = bases;
  if (first === theirs.id) return keepUpToDate(ctx, step);
  const staged = await carriedStagedRefusal(ctx, step);
  if (staged !== undefined) return leaveRefusedMerge(ctx, theirs.id, staged);
  const base = await resolveMergeBaseTree(ctx, bases, await sequencerOrtStrategy(ctx));
  const merged = await mergeLabelInto(ctx, step.head, theirs, base);
  if (merged.kind === 'refused') return leaveRefusedMerge(ctx, theirs.id, merged);
  if (merged.kind === 'conflict') {
    await persistMergeStop(ctx, theirs.id, step.original.message);
    return merged;
  }
  return commitTwoHead(ctx, step, theirs.id, merged.mergedTree);
};

/** git refuses before it merges: `MERGE_HEAD` and `MERGE_MODE` stay, with no `MERGE_MSG`. */
const leaveRefusedMerge = async (
  ctx: Context,
  theirs: ObjectId,
  refusal: WorktreeRefusal,
): Promise<WorktreeRefusal> => {
  await writeMergeHead(ctx, theirs);
  await writeMergeMode(ctx, 'never');
  await clearMergeMsg(ctx);
  return refusal;
};

/** git's `merge -C` commit: the hook pair runs even where a pick's would not (COMMIT_EDITMSG is always written). */
const commitTwoHead = async (
  ctx: Context,
  step: MergeStep,
  theirs: ObjectId,
  tree: ObjectId,
): Promise<MergeStepOutcome> => {
  const edited = await hookRefusal(() => applyEditorMessageHook(ctx, step.original.message));
  if (edited.kind === 'refused') {
    await persistMergeStop(ctx, theirs, step.original.message);
    return { kind: 'hook-refused', error: edited.error };
  }
  const config = await readConfig(ctx);
  const message = sequencerCleanup(
    config.commit?.cleanup,
    config.core?.commentString,
  )(edited.value);
  const reflog = rebaseMergeReflog(subjectLine(message), step.reflogAction);
  const id = await commitMerge(ctx, step, tree, [theirs], reflog, message);
  await runInformationalHook(ctx, 'post-commit');
  return { kind: 'committed', id };
};

/** A two-head merge ignores what a hook staged, but not what an octopus's merge hooks left behind. */
const carriedStagedRefusal = async (
  ctx: Context,
  step: MergeStep,
): Promise<WorktreeRefusal | undefined> =>
  step.stagedChangePossible === true ? stagedRefusal(ctx, step) : undefined;

/** git's octopus refuses to start while the index differs from HEAD, whatever the merge touches. */
const stagedRefusal = async (
  ctx: Context,
  step: MergeStep,
): Promise<WorktreeRefusal | undefined> => {
  const localChanges = await stagedChangePaths(ctx, await treeOf(ctx, step.head));
  return localChanges.length === 0 ? undefined : { kind: 'refused', localChanges, untracked: [] };
};

/** What the sequencer's own merge reads for the inner merges of a virtual base; there is no `-X` here. */
const sequencerOrtStrategy = async (ctx: Context): Promise<OrtStrategyOptions> => ({
  renames: {},
  ...(await readSequencerMergeConfig(ctx)),
});

/** Merge the labelled commit `theirs` into `head` over their merge base. */
const mergeLabelInto = async (
  ctx: Context,
  head: ObjectId,
  theirs: { readonly id: ObjectId; readonly name: string },
  base: MergeBaseTree,
): Promise<MergeTreesOutcome> =>
  mergeTreesUnderLock(ctx, {
    baseTree: base.tree,
    ours: head,
    theirsTree: await treeOf(ctx, theirs.id),
    labels: mergeLabelsWithBase(theirs.name, base.label),
    indexAs: 'head-tree',
  });

/** git's `do_merge` writes MERGE_HEAD without a line feed, and MERGE_MSG verbatim. */
const persistMergeStop = async (ctx: Context, theirs: ObjectId, message: string): Promise<void> => {
  await writeMergeHead(ctx, theirs);
  await writeMergeMode(ctx, 'never');
  await writeMergeMsg(ctx, message);
};

const commitMerge = async (
  ctx: Context,
  step: MergeStep,
  tree: ObjectId,
  merged: ReadonlyArray<ObjectId>,
  reflog: string,
  message = step.original.message,
): Promise<ObjectId> => {
  const id = await createCommit(ctx, {
    tree,
    parents: [step.head, ...merged],
    author: step.original.author,
    committer: await resolveCurrentIdentity(ctx),
    message,
    extraHeaders: [],
  });
  await advanceHeadToMerge(ctx, step, id, reflog);
  await removeAutoMerge(ctx);
  return id;
};

/** Move HEAD from the step's head to the recreated merge. */
const advanceHeadToMerge = async (
  ctx: Context,
  step: MergeStep,
  id: ObjectId,
  message: string,
): Promise<void> => {
  await getRefStore(ctx).applyRefUpdates([
    {
      kind: 'set',
      name: HEAD,
      id,
      expected: step.head,
      reflog: { oldId: step.head, newId: id, message },
    },
  ]);
};
